import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { User } from '../../users/entities/user.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { Video } from './video.entity';
import { VideoStatus } from './video-status.enum';

describe('Video Entity (integration)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource([User, Channel, Video], {
      synchronize: false,
    });
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await cleanAllTables(dataSource);
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createOwnerChannel(suffix = '1'): Promise<Channel> {
    const user = await userRepo.save(
      userRepo.create({
        email: `creator${suffix}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    return channelRepo.save(
      channelRepo.create({
        name: `creator${suffix}`,
        nickname: `creator_${suffix}`,
        user_id: user.id,
      }),
    );
  }

  it('should persist a video with draft default status and 10 GiB bigint size', async () => {
    const channel = await createOwnerChannel();
    const tenGiB = String(10 * 1024 * 1024 * 1024);

    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'aB3_k9LmN2q',
        title: 'Large 4K Video',
        original_filename: '4k-demo.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: tenGiB,
        storage_key: `videos/${channel.id}/test/source.mp4`,
        upload_id: 'upload-123',
      }),
    );

    expect(saved.id).toBeDefined();
    expect(saved.status).toBe(VideoStatus.DRAFT);
    expect(saved.file_size_bytes).toBe('10737418240');
    expect(saved.thumbnail_key).toBeNull();
    expect(saved.duration_seconds).toBeNull();
    expect(saved.metadata).toBeNull();
    expect(saved.processing_error).toBeNull();
    expect(saved.created_at).toBeInstanceOf(Date);
    expect(saved.updated_at).toBeInstanceOf(Date);
  });

  it('should enforce unique constraint on slug', async () => {
    const channel = await createOwnerChannel();

    await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'dupSlug1234',
        title: 'Video 1',
        original_filename: 'v1.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: '1024',
        storage_key: 'videos/c/1/source.mp4',
      }),
    );

    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: channel.id,
          slug: 'dupSlug1234',
          title: 'Video 2',
          original_filename: 'v2.mp4',
          mime_type: 'video/mp4',
          file_size_bytes: '2048',
          storage_key: 'videos/c/2/source.mp4',
        }),
      ),
    ).rejects.toThrow();
  });

  it('should cascade delete videos when channel is deleted', async () => {
    const channel = await createOwnerChannel();

    const video = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'cascDel1234',
        title: 'Cascade Video',
        original_filename: 'v.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: '512',
        storage_key: 'videos/c/3/source.mp4',
      }),
    );

    await channelRepo.delete({ id: channel.id });

    const found = await videoRepo.findOneBy({ id: video.id });
    expect(found).toBeNull();
  });

  it('should persist JSONB technical metadata and status transitions', async () => {
    const channel = await createOwnerChannel();

    const video = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'metaVid1234',
        title: 'Processed Video',
        status: VideoStatus.READY,
        original_filename: 'demo.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: '204800',
        storage_key: 'videos/c/4/source.mp4',
        thumbnail_key: 'thumbnails/c/4/thumb.jpg',
        duration_seconds: 12.5,
        width: 1920,
        height: 1080,
        metadata: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          fps: 30,
          bitrate: 1500000,
          formatName: 'mov,mp4',
        },
      }),
    );

    const reloaded = await videoRepo.findOneByOrFail({ id: video.id });
    expect(reloaded.status).toBe(VideoStatus.READY);
    expect(reloaded.duration_seconds).toBeCloseTo(12.5);
    expect(reloaded.metadata?.videoCodec).toBe('h264');
  });
});
