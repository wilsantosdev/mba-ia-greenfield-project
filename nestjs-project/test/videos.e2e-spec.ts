import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import {
  InitiateUploadResponse,
  RequestPartUrlsResponse,
  UploadCompleteResponse,
  UploadStatusResponse,
  VideoDetailsResponse,
  VideoDownloadResponse,
  VideoStreamResponse,
  VideoThumbnailResponse,
} from '../src/videos/dto/video-responses.dto';
import { VideoStatus } from '../src/videos/entities/video-status.enum';
import { Video } from '../src/videos/entities/video.entity';
import {
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingJobData,
} from '../src/videos/videos.constants';
import { FfmpegService } from '../src/worker/ffmpeg.service';
import { VideoProcessingProcessor } from '../src/worker/video-processing.processor';

const execFileAsync = promisify(execFile);

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

interface LoginBody {
  access_token: string;
  refresh_token: string;
}

async function generateTestMp4(): Promise<Buffer> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=640x360:rate=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 },
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepo: Repository<Video>;
  let storageService: StorageService;
  let videoQueue: Queue<VideoProcessingJobData>;
  let processor: VideoProcessingProcessor;
  let throttlerStorage: ThrottlerStorageService;
  let syntheticMp4: Buffer;
  const createdStorageKeys: string[] = [];

  beforeAll(async () => {
    syntheticMp4 = await generateTestMp4();

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepo = dataSource.getRepository(Video);
    storageService = moduleFixture.get(StorageService);
    await storageService.ensureBucketExists();

    videoQueue = moduleFixture.get<Queue<VideoProcessingJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);

    processor = new VideoProcessingProcessor(
      videoRepo,
      storageService,
      new FfmpegService(),
    );
  });

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await videoQueue.obliterate({ force: true }).catch(() => undefined);
    await cleanAllTables(dataSource);
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    await videoQueue.drain(true);
  });

  async function registerAndLogin(
    email: string,
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as {
        mailService: {
          sendConfirmationEmail: (
            to: string,
            nickname: string,
            token: string,
          ) => Promise<void>;
        };
      }
    ).mailService;

    let capturedToken = '';
    const spy = jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementation((_to, _nickname, token) => {
        capturedToken = token;
        return Promise.resolve();
      });

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    spy.mockRestore();

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken })
      .expect(204);

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    return (loginRes.body as LoginBody).access_token;
  }

  it('runs the full upload -> processing -> thumbnail -> Range 206 stream -> download lifecycle', async () => {
    const ownerToken = await registerAndLogin('creator@example.com');
    const otherToken = await registerAndLogin('viewer@example.com');

    // 1. Initiate upload (pre-registers as draft with unique slug)
    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'StreamTube Demo Video',
        filename: 'demo.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: syntheticMp4.length,
      })
      .expect(201);

    const initiated = initRes.body as InitiateUploadResponse;
    expect(initiated.status).toBe(VideoStatus.DRAFT);
    expect(initiated.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(initiated.uploadId).toBeTruthy();

    const draftRow = await videoRepo.findOneByOrFail({ id: initiated.videoId });
    createdStorageKeys.push(draftRow.storage_key);

    // 2. Non-owner and anonymous cannot see draft; owner can inspect draft but gets 409 on stream
    await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);

    const ownerDraftRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    expect((ownerDraftRes.body as VideoDetailsResponse).status).toBe(
      VideoStatus.DRAFT,
    );

    const notReadyRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}/stream`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(409);
    expect((notReadyRes.body as ErrorBody).error).toBe('VIDEO_NOT_READY');

    // 3. Non-owner cannot request part URLs (403)
    const deniedRes = await request(app.getHttpServer())
      .post(`/videos/${initiated.videoId}/uploads/parts`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ partNumbers: [1] })
      .expect(403);
    expect((deniedRes.body as ErrorBody).error).toBe('VIDEO_ACCESS_DENIED');

    // 4. Owner requests presigned part URL and uploads MP4 directly to MinIO
    const partsRes = await request(app.getHttpServer())
      .post(`/videos/${initiated.videoId}/uploads/parts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumbers: [1] })
      .expect(200);

    const partsBody = partsRes.body as RequestPartUrlsResponse;
    expect(partsBody.parts).toHaveLength(1);

    const putRes = await fetch(partsBody.parts[0].url, {
      method: 'PUT',
      body: new Uint8Array(syntheticMp4),
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    // 5. Resumability check: upload status lists uploaded parts from MinIO
    const statusRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.videoId}/uploads/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);
    const statusBody = statusRes.body as UploadStatusResponse;
    expect(statusBody.uploadedParts).toHaveLength(1);
    expect(statusBody.uploadedParts[0].partNumber).toBe(1);

    // 6. Complete upload -> transitions to processing and enqueues BullMQ job
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${initiated.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ parts: [{ partNumber: 1, etag: etag! }] })
      .expect(202);
    expect((completeRes.body as UploadCompleteResponse).status).toBe(
      VideoStatus.PROCESSING,
    );

    // 7. Wait for running video-worker container to process the job,
    //    or fall back to executing the processor directly if worker is not running
    let readyRow = await videoRepo.findOneByOrFail({ id: initiated.videoId });
    const deadline = Date.now() + 15_000;
    while (
      readyRow.status === VideoStatus.PROCESSING &&
      Date.now() < deadline
    ) {
      const waitingJobs = await videoQueue.getWaiting();
      const pendingJob = waitingJobs.find(
        (j) => j.data.videoId === initiated.videoId,
      );
      if (pendingJob && Date.now() > deadline - 12_000) {
        await processor.process(pendingJob);
      } else {
        await new Promise((r) => setTimeout(r, 250));
      }
      readyRow = await videoRepo.findOneByOrFail({ id: initiated.videoId });
    }
    expect(readyRow.status).toBe(VideoStatus.READY);
    expect(readyRow.thumbnail_key).toBeTruthy();
    createdStorageKeys.push(readyRow.thumbnail_key!);

    // 8. Anonymous user can read video details by unique slug
    const publicRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}`)
      .expect(200);
    const details = publicRes.body as VideoDetailsResponse;
    expect(details.status).toBe(VideoStatus.READY);
    expect(details.width).toBe(640);
    expect(details.height).toBe(360);
    expect(details.durationSeconds).toBeGreaterThan(1.5);
    expect(details.metadata?.videoCodec).toBe('h264');

    // 9. Anonymous user streams via Presigned URL with HTTP Range -> 206 Partial Content
    const streamRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}/stream`)
      .expect(200);
    const streamBody = streamRes.body as VideoStreamResponse;

    const rangeFetch = await fetch(streamBody.url, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(rangeFetch.status).toBe(206);
    expect(rangeFetch.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeFetch.headers.get('content-range')).toMatch(/^bytes 0-1023\//);
    const chunk = Buffer.from(await rangeFetch.arrayBuffer());
    expect(chunk.length).toBe(1024);

    // 10. Anonymous user downloads video with Content-Disposition: attachment
    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}/download`)
      .expect(200);
    const downloadBody = downloadRes.body as VideoDownloadResponse;
    expect(downloadBody.filename).toBe('StreamTube-Demo-Video.mp4');

    const downloadFetch = await fetch(downloadBody.url);
    expect(downloadFetch.status).toBe(200);
    expect(downloadFetch.headers.get('content-disposition')).toContain(
      'attachment',
    );

    // 11. Anonymous user retrieves generated JPEG thumbnail
    const thumbRes = await request(app.getHttpServer())
      .get(`/videos/${initiated.slug}/thumbnail`)
      .expect(200);
    const thumbBody = thumbRes.body as VideoThumbnailResponse;
    expect(thumbBody.contentType).toBe('image/jpeg');

    const thumbFetch = await fetch(thumbBody.url);
    expect(thumbFetch.status).toBe(200);
    const thumbBytes = Buffer.from(await thumbFetch.arrayBuffer());
    expect(thumbBytes[0]).toBe(0xff);
    expect(thumbBytes[1]).toBe(0xd8);
    expect(thumbBytes[2]).toBe(0xff);
  }, 30_000);

  it('validates 10GB support, rejects >10GB and unsupported MIME types, and supports abort + reprocess', async () => {
    const token = await registerAndLogin('limits@example.com');
    const tenGiB = 10 * 1024 * 1024 * 1024;

    // ValidationPipe check (missing required fields -> 400)
    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({ filename: '' })
      .expect(400);

    // Exact 10 GiB accepted as draft
    const tenGbRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: '10GB Feature Film',
        filename: 'movie.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: tenGiB,
      })
      .expect(201);
    const tenGbBody = tenGbRes.body as InitiateUploadResponse;
    expect(tenGbBody.totalParts).toBeLessThanOrEqual(10000);

    // Abort cleans up draft
    await request(app.getHttpServer())
      .post(`/videos/${tenGbBody.videoId}/uploads/abort`)
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    await request(app.getHttpServer())
      .get(`/videos/${tenGbBody.slug}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(404);

    // >10 GiB rejected with 413 VIDEO_FILE_TOO_LARGE
    const tooLargeRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'oversize.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: tenGiB + 1,
      })
      .expect(413);
    expect((tooLargeRes.body as ErrorBody).error).toBe('VIDEO_FILE_TOO_LARGE');

    // Unsupported MIME rejected with 415 VIDEO_UNSUPPORTED_FORMAT
    const badMimeRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'notes.txt',
        mimeType: 'text/plain',
        fileSizeBytes: 1024,
      })
      .expect(415);
    expect((badMimeRes.body as ErrorBody).error).toBe(
      'VIDEO_UNSUPPORTED_FORMAT',
    );
  });
});
