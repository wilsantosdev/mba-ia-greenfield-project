import { Queue } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import {
  ChannelNotFoundException,
  VideoAccessDeniedException,
  VideoFileTooLargeException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoUnsupportedFormatException,
  VideoUploadIncompleteException,
  VideoUploadInvalidStateException,
} from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { VideoStatus } from './entities/video-status.enum';
import { Video } from './entities/video.entity';
import {
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_ATTEMPTS,
  VideoProcessingJobData,
} from './videos.constants';
import { VideosService } from './videos.service';

const TEN_GIB = 10 * 1024 * 1024 * 1024;

describe('VideosService (unit)', () => {
  let service: VideosService;
  let videoRepo: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    delete: jest.Mock;
  };
  let channelsService: jest.Mocked<Pick<ChannelsService, 'findByUserId'>>;
  let storageService: jest.Mocked<
    Pick<
      StorageService,
      | 'createMultipartUpload'
      | 'getPresignedPartUrl'
      | 'listUploadedParts'
      | 'completeMultipartUpload'
      | 'abortMultipartUpload'
      | 'headObject'
      | 'deleteObject'
      | 'getPresignedGetUrl'
    >
  >;
  let videoQueue: jest.Mocked<Pick<Queue<VideoProcessingJobData>, 'add'>>;

  const ownerChannel = {
    id: 'channel-1',
    user_id: 'user-1',
    name: 'creator',
    nickname: 'creator',
  } as Channel;

  beforeEach(() => {
    videoRepo = {
      create: jest.fn((data) => ({ id: 'video-1', ...data }) as Video),
      save: jest.fn((entity) =>
        Promise.resolve({ id: 'video-1', ...entity } as Video),
      ),
      findOne: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 1, raw: [] }),
    };

    channelsService = {
      findByUserId: jest.fn().mockResolvedValue(ownerChannel),
    };

    storageService = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-abc'),
      getPresignedPartUrl: jest.fn().mockResolvedValue({
        url: 'http://minio:9000/signed-part',
        expiresAt: '2026-12-29T20:00:00.000Z',
      }),
      listUploadedParts: jest.fn().mockResolvedValue([]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      headObject: jest
        .fn()
        .mockResolvedValue({ contentLength: 1024, contentType: 'video/mp4' }),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      getPresignedGetUrl: jest.fn().mockResolvedValue({
        url: 'http://minio:9000/signed-get',
        expiresAt: '2026-12-29T20:00:00.000Z',
      }),
    };

    videoQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' } as never),
    };

    service = new VideosService(
      videoRepo as unknown as Repository<Video>,
      channelsService as unknown as ChannelsService,
      storageService as unknown as StorageService,
      videoQueue as unknown as Queue<VideoProcessingJobData>,
      {
        redisHost: 'redis',
        redisPort: 6379,
        redisPassword: undefined,
        videoQueueConcurrency: 2,
        videoMaxFileSizeBytes: TEN_GIB,
      },
    );
  });

  describe('initiateUpload', () => {
    it('should accept an exact 10 GiB video and create a draft with unique slug', async () => {
      const result = await service.initiateUpload('user-1', {
        filename: '4k-movie.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: TEN_GIB,
      });

      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.title).toBe('4k-movie');
      expect(result.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(result.uploadId).toBe('upload-abc');
      expect(result.totalParts).toBeLessThanOrEqual(10000);
      expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
        'videos/channel-1/video-1/source.mp4',
        'video/mp4',
      );
    });

    it('should reject files larger than 10 GiB with VideoFileTooLargeException', async () => {
      await expect(
        service.initiateUpload('user-1', {
          filename: 'too-big.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: TEN_GIB + 1,
        }),
      ).rejects.toThrow(VideoFileTooLargeException);
    });

    it('should reject unsupported MIME types with VideoUnsupportedFormatException', async () => {
      await expect(
        service.initiateUpload('user-1', {
          filename: 'malware.exe',
          mimeType: 'application/octet-stream',
          fileSizeBytes: 1024,
        }),
      ).rejects.toThrow(VideoUnsupportedFormatException);
    });

    it('should throw ChannelNotFoundException when user has no channel', async () => {
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.initiateUpload('user-1', {
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: 1024,
        }),
      ).rejects.toThrow(ChannelNotFoundException);
    });

    it('should retry slug generation when a unique slug collision occurs', async () => {
      const uniqueErr = new QueryFailedError('INSERT', [], new Error('dup'));
      Object.assign(uniqueErr, {
        code: '23505',
        detail: 'Key (slug)=(abc12345678) already exists.',
      });

      videoRepo.save
        .mockRejectedValueOnce(uniqueErr)
        .mockImplementation((entity) =>
          Promise.resolve({ id: 'video-1', ...entity } as Video),
        );

      const result = await service.initiateUpload('user-1', {
        title: 'Retry Test',
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 1024,
      });

      expect(result.title).toBe('Retry Test');
      // 1 failed + 1 success draft insert + 1 save with upload_id
      expect(videoRepo.save).toHaveBeenCalledTimes(3);
    });

    it('should delete the draft record if storage createMultipartUpload fails', async () => {
      storageService.createMultipartUpload.mockRejectedValue(
        new Error('S3 down'),
      );

      await expect(
        service.initiateUpload('user-1', {
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: 1024,
        }),
      ).rejects.toThrow('S3 down');

      expect(videoRepo.delete).toHaveBeenCalledWith({ id: 'video-1' });
    });
  });

  describe('getUploadPartUrls & ownership', () => {
    it('should reject non-owners with VideoAccessDeniedException', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'video-1',
        channel_id: 'other-channel',
        status: VideoStatus.DRAFT,
        upload_id: 'up-1',
        file_size_bytes: '1024',
      } as Video);

      await expect(
        service.getUploadPartUrls('user-1', 'video-1', { partNumbers: [1] }),
      ).rejects.toThrow(VideoAccessDeniedException);
    });

    it('should reject missing videos with VideoNotFoundException', async () => {
      videoRepo.findOne.mockResolvedValue(null);

      await expect(
        service.getUploadPartUrls('user-1', 'missing', { partNumbers: [1] }),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('should reject part numbers exceeding totalParts', async () => {
      videoRepo.findOne.mockResolvedValue({
        id: 'video-1',
        channel_id: 'channel-1',
        status: VideoStatus.DRAFT,
        upload_id: 'up-1',
        file_size_bytes: '1024',
        storage_key: 'videos/channel-1/video-1/source.mp4',
      } as Video);

      await expect(
        service.getUploadPartUrls('user-1', 'video-1', { partNumbers: [2] }),
      ).rejects.toThrow(VideoUploadIncompleteException);
    });
  });

  describe('completeUpload & abortUpload', () => {
    const draftVideo = {
      id: 'video-1',
      slug: 'aB3_k9LmN2q',
      channel_id: 'channel-1',
      status: VideoStatus.DRAFT,
      upload_id: 'upload-abc',
      storage_key: 'videos/channel-1/video-1/source.mp4',
      file_size_bytes: '1024',
    } as Video;

    it('should complete multipart upload, transition to processing, and enqueue BullMQ job', async () => {
      videoRepo.findOne.mockResolvedValue({ ...draftVideo });

      const result = await service.completeUpload('user-1', 'video-1', {
        parts: [{ partNumber: 1, etag: '"etag-1"' }],
      });

      expect(result).toEqual({
        videoId: 'video-1',
        slug: 'aB3_k9LmN2q',
        status: VideoStatus.PROCESSING,
      });
      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        draftVideo.storage_key,
        'upload-abc',
        [{ partNumber: 1, etag: '"etag-1"' }],
      );
      expect(videoQueue.add).toHaveBeenCalledWith(
        VIDEO_PROCESS_JOB,
        {
          videoId: 'video-1',
          channelId: 'channel-1',
          storageKey: draftVideo.storage_key,
        },
        expect.objectContaining({
          attempts: VIDEO_PROCESSING_ATTEMPTS,
        }),
      );
    });

    it('should throw VideoUploadInvalidStateException when completing a non-draft video', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...draftVideo,
        status: VideoStatus.READY,
        upload_id: null,
      });

      await expect(
        service.completeUpload('user-1', 'video-1', {
          parts: [{ partNumber: 1, etag: '"etag-1"' }],
        }),
      ).rejects.toThrow(VideoUploadInvalidStateException);
    });

    it('should abort draft upload in storage and delete the draft row', async () => {
      videoRepo.findOne.mockResolvedValue({ ...draftVideo });

      await service.abortUpload('user-1', 'video-1');

      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
        draftVideo.storage_key,
        'upload-abc',
      );
      expect(videoRepo.delete).toHaveBeenCalledWith({ id: 'video-1' });
    });
  });

  describe('findBySlug, stream, download, thumbnail, and reprocess', () => {
    const readyVideo = {
      id: 'video-1',
      slug: 'readySlug12',
      channel_id: 'channel-1',
      title: 'Ready Clip',
      status: VideoStatus.READY,
      original_filename: 'ready.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: '4096',
      storage_key: 'videos/channel-1/video-1/source.mp4',
      thumbnail_key: 'thumbnails/channel-1/video-1/thumb.jpg',
      upload_id: null,
      duration_seconds: 10.5,
      width: 1280,
      height: 720,
      metadata: {
        videoCodec: 'h264',
        audioCodec: 'aac',
        fps: 24,
        bitrate: 1000000,
        formatName: 'mp4',
      },
      processing_error: null,
      created_at: new Date('2026-12-29T10:00:00.000Z'),
      updated_at: new Date('2026-12-29T10:05:00.000Z'),
    } as Video;

    it('should allow anonymous callers to inspect, stream, download, and fetch thumbnail for ready videos', async () => {
      videoRepo.findOne.mockResolvedValue(readyVideo);

      const details = await service.findBySlug('readySlug12');
      expect(details.slug).toBe('readySlug12');
      expect(details.durationSeconds).toBe(10.5);

      const stream = await service.getStreamUrl('readySlug12');
      expect(stream.url).toContain('signed-get');

      const download = await service.getDownloadUrl('readySlug12');
      expect(download.filename).toBe('Ready-Clip.mp4');
      expect(storageService.getPresignedGetUrl).toHaveBeenCalledWith(
        readyVideo.storage_key,
        expect.objectContaining({
          responseContentDisposition: 'attachment; filename="Ready-Clip.mp4"',
        }),
      );

      const thumb = await service.getThumbnailUrl('readySlug12');
      expect(thumb.contentType).toBe('image/jpeg');
    });

    it('should hide non-ready videos from anonymous and non-owner callers with VideoNotFoundException', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...readyVideo,
        status: VideoStatus.DRAFT,
      });

      await expect(service.findBySlug('readySlug12')).rejects.toThrow(
        VideoNotFoundException,
      );

      channelsService.findByUserId.mockResolvedValue({
        id: 'other-channel',
      } as Channel);
      await expect(service.findBySlug('readySlug12', 'user-2')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('should allow owner to inspect draft metadata but reject stream with VideoNotReadyException', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...readyVideo,
        status: VideoStatus.PROCESSING,
      });

      const details = await service.findBySlug('readySlug12', 'user-1');
      expect(details.status).toBe(VideoStatus.PROCESSING);

      await expect(
        service.getStreamUrl('readySlug12', 'user-1'),
      ).rejects.toThrow(VideoNotReadyException);
    });

    it('should allow owner to reprocess a failed video and reject non-failed videos', async () => {
      videoRepo.findOne.mockResolvedValue({
        ...readyVideo,
        status: VideoStatus.FAILED,
        processing_error: 'Transient failure',
      });

      const res = await service.reprocessVideo('user-1', 'video-1');
      expect(res.status).toBe(VideoStatus.PROCESSING);
      expect(videoQueue.add).toHaveBeenCalledTimes(1);

      videoRepo.findOne.mockResolvedValue(readyVideo);
      await expect(service.reprocessVideo('user-1', 'video-1')).rejects.toThrow(
        VideoUploadInvalidStateException,
      );
    });
  });
});
