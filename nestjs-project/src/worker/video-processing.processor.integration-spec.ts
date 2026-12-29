import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { Job, UnrecoverableError } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingJobData } from '../videos/videos.constants';
import { FfmpegService } from './ffmpeg.service';
import { VideoProcessingProcessor } from './video-processing.processor';

const execFileAsync = promisify(execFile);

async function generateSyntheticMp4(): Promise<Buffer> {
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

describe('VideoProcessingProcessor (integration — real Postgres + MinIO + FFmpeg)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let videoRepo: Repository<Video>;
  let channelsService: ChannelsService;
  let storageService: StorageService;
  let ffmpegService: FfmpegService;
  let processor: VideoProcessingProcessor;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, Video, RefreshToken, VerificationToken],
      { synchronize: false },
    );
    await dataSource.initialize();

    userRepo = dataSource.getRepository(User);
    videoRepo = dataSource.getRepository(Video);
    channelsService = new ChannelsService(dataSource);

    const sCfg = storageConfig();
    storageService = new StorageService({
      ...sCfg,
      publicEndpoint: sCfg.endpoint,
    });
    await storageService.ensureBucketExists();

    ffmpegService = new FfmpegService();
    processor = new VideoProcessingProcessor(
      videoRepo,
      storageService,
      ffmpegService,
    );
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    storageService.onModuleDestroy();
    await cleanAllTables(dataSource);
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function seedProcessingVideo(
    suffix: string,
    payload: Buffer,
  ): Promise<Video> {
    const user = await userRepo.save(
      userRepo.create({
        email: `worker_int_${suffix}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    const channel = await channelsService.createChannel(user.id, user.email);
    const key = `worker-tests/${randomUUID()}/source.mp4`;
    createdKeys.push(key);
    await storageService.putObject(key, payload, 'video/mp4');

    return videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: `wrk${suffix.padEnd(8, '0').slice(0, 8)}`,
        title: 'Synthetic MP4',
        status: VideoStatus.PROCESSING,
        original_filename: 'synthetic.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: String(payload.length),
        storage_key: key,
      }),
    );
  }

  it('should extract real metadata, generate JPEG thumbnail in MinIO, and mark video ready', async () => {
    const mp4Buffer = await generateSyntheticMp4();
    const video = await seedProcessingVideo('ok1', mp4Buffer);

    const job = {
      id: 'int-job-1',
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
    } as Job<VideoProcessingJobData>;

    await processor.process(job);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.READY);
    expect(updated.duration_seconds).toBeGreaterThanOrEqual(1.8);
    expect(updated.duration_seconds).toBeLessThanOrEqual(2.5);
    expect(updated.width).toBe(640);
    expect(updated.height).toBe(360);
    expect(updated.metadata?.videoCodec).toBe('h264');
    expect(updated.thumbnail_key).toBe(
      `thumbnails/${video.channel_id}/${video.id}/thumb.jpg`,
    );
    createdKeys.push(updated.thumbnail_key!);

    const { url: thumbUrl } = await storageService.getPresignedGetUrl(
      updated.thumbnail_key!,
      { internal: true },
    );
    const thumbRes = await fetch(thumbUrl);
    expect(thumbRes.status).toBe(200);
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
    // JPEG SOI magic bytes: FF D8 FF
    expect(thumbBytes[0]).toBe(0xff);
    expect(thumbBytes[1]).toBe(0xd8);
    expect(thumbBytes[2]).toBe(0xff);
  }, 30_000);

  it('should mark video failed with processing_error when uploaded bytes are corrupted', async () => {
    const corruptBuffer = Buffer.from('this-is-not-a-valid-video-file');
    const video = await seedProcessingVideo('bad', corruptBuffer);

    const job = {
      id: 'int-job-2',
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
    } as Job<VideoProcessingJobData>;

    let thrown: unknown;
    try {
      await processor.process(job);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(UnrecoverableError);
    await processor.onFailed(job, thrown as Error);

    const updated = await videoRepo.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.FAILED);
    expect(updated.processing_error).toBeTruthy();
  });
});
