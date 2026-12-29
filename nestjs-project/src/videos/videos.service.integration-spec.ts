import { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { VideoStatus } from './entities/video-status.enum';
import { Video } from './entities/video.entity';
import {
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingJobData,
} from './videos.constants';
import { VideosService } from './videos.service';

describe('VideosService (integration — Postgres + MinIO + Redis)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let videoRepo: Repository<Video>;
  let channelsService: ChannelsService;
  let storageService: StorageService;
  let videoQueue: Queue<VideoProcessingJobData>;
  let videosService: VideosService;
  const createdStorageKeys: string[] = [];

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

    const qCfg = queueConfig();
    videoQueue = new Queue<VideoProcessingJobData>(VIDEO_PROCESSING_QUEUE, {
      connection: {
        host: qCfg.redisHost,
        port: qCfg.redisPort,
        ...(qCfg.redisPassword ? { password: qCfg.redisPassword } : {}),
      },
    });

    videosService = new VideosService(
      videoRepo,
      channelsService,
      storageService,
      videoQueue,
      qCfg,
    );
  });

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await videoQueue.obliterate({ force: true }).catch(() => undefined);
    await videoQueue.close();
    storageService.onModuleDestroy();
    await cleanAllTables(dataSource);
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await videoQueue.drain(true);
  });

  async function createAuthenticatedOwner(suffix = '1'): Promise<User> {
    const user = await userRepo.save(
      userRepo.create({
        email: `vid_owner_${suffix}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    await channelsService.createChannel(user.id, user.email);
    return user;
  }

  it('should orchestrate initiate -> presign -> PUT MinIO -> status -> complete -> enqueue BullMQ job', async () => {
    const user = await createAuthenticatedOwner('1');
    const payload = Buffer.from('real-video-part-bytes-for-integration-test');

    const init = await videosService.initiateUpload(user.id, {
      title: 'Integration Clip',
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: payload.length,
    });

    expect(init.status).toBe(VideoStatus.DRAFT);
    expect(init.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);

    const persistedDraft = await videoRepo.findOneByOrFail({
      id: init.videoId,
    });
    createdStorageKeys.push(persistedDraft.storage_key);

    const signed = await videosService.getUploadPartUrls(
      user.id,
      init.videoId,
      { partNumbers: [1] },
    );
    expect(signed.parts).toHaveLength(1);

    const putRes = await fetch(signed.parts[0].url, {
      method: 'PUT',
      body: payload,
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const status = await videosService.getUploadStatus(user.id, init.videoId);
    expect(status.uploadedParts).toHaveLength(1);
    expect(status.uploadedParts[0].partNumber).toBe(1);

    const completed = await videosService.completeUpload(
      user.id,
      init.videoId,
      { parts: [{ partNumber: 1, etag: etag! }] },
    );
    expect(completed.status).toBe(VideoStatus.PROCESSING);

    const reloaded = await videoRepo.findOneByOrFail({ id: init.videoId });
    expect([
      VideoStatus.PROCESSING,
      VideoStatus.READY,
      VideoStatus.FAILED,
    ]).toContain(reloaded.status);
    expect(reloaded.upload_id).toBeNull();

    const jobs = await videoQueue.getJobs([
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed',
    ]);
    expect(jobs.some((j) => j.data.videoId === init.videoId)).toBe(true);
  });

  it('should abort draft upload in MinIO and delete draft record in PostgreSQL', async () => {
    const user = await createAuthenticatedOwner('2');

    const init = await videosService.initiateUpload(user.id, {
      filename: 'to-abort.mp4',
      mimeType: 'video/mp4',
      fileSizeBytes: 1024,
    });

    await videosService.abortUpload(user.id, init.videoId);

    const found = await videoRepo.findOneBy({ id: init.videoId });
    expect(found).toBeNull();
  });
});
