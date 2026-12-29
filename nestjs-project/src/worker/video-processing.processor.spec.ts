import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingJobData } from '../videos/videos.constants';
import { FfmpegService, InvalidMediaError } from './ffmpeg.service';
import { VideoProcessingProcessor } from './video-processing.processor';

describe('VideoProcessingProcessor (unit)', () => {
  let processor: VideoProcessingProcessor;
  let videoRepo: {
    findOne: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let storageService: jest.Mocked<
    Pick<StorageService, 'headObject' | 'getPresignedGetUrl' | 'putObject'>
  >;
  let ffmpegService: jest.Mocked<
    Pick<FfmpegService, 'probe' | 'generateThumbnail'>
  >;

  const makeJob = (
    overrides: Partial<Job<VideoProcessingJobData>> = {},
  ): Job<VideoProcessingJobData> =>
    ({
      id: 'job-1',
      data: {
        videoId: 'video-1',
        channelId: 'channel-1',
        storageKey: 'videos/channel-1/video-1/source.mp4',
      },
      attemptsMade: 1,
      opts: { attempts: 3 },
      ...overrides,
    }) as Job<VideoProcessingJobData>;

  beforeEach(() => {
    videoRepo = {
      findOne: jest.fn(),
      save: jest.fn((v) => Promise.resolve(v)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    storageService = {
      headObject: jest.fn().mockResolvedValue({ contentLength: 2048 }),
      getPresignedGetUrl: jest.fn().mockResolvedValue({
        url: 'http://minio:9000/internal-presigned',
        expiresAt: '2026-12-29T21:00:00.000Z',
      }),
      putObject: jest.fn().mockResolvedValue(undefined),
    };

    ffmpegService = {
      probe: jest.fn().mockResolvedValue({
        durationSeconds: 20,
        width: 1280,
        height: 720,
        metadata: {
          videoCodec: 'h264',
          audioCodec: 'aac',
          fps: 30,
          bitrate: 1200000,
          formatName: 'mp4',
        },
      }),
      generateThumbnail: jest
        .fn()
        .mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
    };

    processor = new VideoProcessingProcessor(
      videoRepo as unknown as Repository<Video>,
      storageService as unknown as StorageService,
      ffmpegService as unknown as FfmpegService,
    );
  });

  it('should probe video, upload thumbnail, and mark video ready', async () => {
    const video = {
      id: 'video-1',
      channel_id: 'channel-1',
      status: VideoStatus.PROCESSING,
      storage_key: 'videos/channel-1/video-1/source.mp4',
    } as Video;
    videoRepo.findOne.mockResolvedValue(video);

    await processor.process(makeJob());

    expect(storageService.getPresignedGetUrl).toHaveBeenCalledWith(
      video.storage_key,
      expect.objectContaining({ internal: true }),
    );
    expect(ffmpegService.generateThumbnail).toHaveBeenCalledWith(
      'http://minio:9000/internal-presigned',
      2,
    );
    expect(storageService.putObject).toHaveBeenCalledWith(
      'thumbnails/channel-1/video-1/thumb.jpg',
      expect.any(Buffer),
      'image/jpeg',
    );
    expect(video.status).toBe(VideoStatus.READY);
    expect(video.duration_seconds).toBe(20);
    expect(video.width).toBe(1280);
    expect(video.height).toBe(720);
    expect(video.thumbnail_key).toBe('thumbnails/channel-1/video-1/thumb.jpg');
  });

  it('should throw UnrecoverableError on invalid/corrupted media', async () => {
    videoRepo.findOne.mockResolvedValue({
      id: 'video-1',
      channel_id: 'channel-1',
      status: VideoStatus.PROCESSING,
      storage_key: 'videos/channel-1/video-1/source.mp4',
    } as Video);
    ffmpegService.probe.mockRejectedValue(
      new InvalidMediaError('No video stream'),
    );

    await expect(processor.process(makeJob())).rejects.toThrow(
      UnrecoverableError,
    );
  });

  it('should not mark failed on transient error before final attempt, and mark failed on final attempt or UnrecoverableError', async () => {
    await processor.onFailed(
      makeJob({ attemptsMade: 1, opts: { attempts: 3 } }),
      new Error('Temporary network error'),
    );
    expect(videoRepo.update).not.toHaveBeenCalled();

    await processor.onFailed(
      makeJob({ attemptsMade: 1, opts: { attempts: 3 } }),
      new UnrecoverableError('Corrupt file'),
    );
    expect(videoRepo.update).toHaveBeenCalledWith(
      { id: 'video-1' },
      { status: VideoStatus.FAILED, processing_error: 'Corrupt file' },
    );

    videoRepo.update.mockClear();

    await processor.onFailed(
      makeJob({ attemptsMade: 3, opts: { attempts: 3 } }),
      new Error('Storage unavailable'),
    );
    expect(videoRepo.update).toHaveBeenCalledWith(
      { id: 'video-1' },
      { status: VideoStatus.FAILED, processing_error: 'Storage unavailable' },
    );
  });
});
