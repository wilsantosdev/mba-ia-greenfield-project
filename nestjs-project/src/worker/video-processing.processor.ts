import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { Video } from '../videos/entities/video.entity';
import {
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingJobData,
} from '../videos/videos.constants';
import {
  FfmpegService,
  InvalidMediaError,
  VideoProbeResult,
} from './ffmpeg.service';

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    const { videoId, channelId, storageKey } = job.data;
    this.logger.log(`Processing video job ${job.id} for video ${videoId}`);

    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      throw new UnrecoverableError(`Video ${videoId} not found in database`);
    }

    const head = await this.storageService.headObject(storageKey);
    if (!head) {
      throw new UnrecoverableError(
        `Video object not found in storage at key ${storageKey}`,
      );
    }

    const { url: internalUrl } = await this.storageService.getPresignedGetUrl(
      storageKey,
      { internal: true, expiresInSeconds: 1800 },
    );

    let probeResult: VideoProbeResult;
    try {
      probeResult = await this.ffmpegService.probe(internalUrl);
    } catch (err) {
      if (err instanceof InvalidMediaError) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }

    const thumbnailTimestamp =
      probeResult.durationSeconds > 1
        ? Math.min(probeResult.durationSeconds * 0.1, 5)
        : 0;

    let thumbnailBuffer: Buffer;
    try {
      thumbnailBuffer = await this.ffmpegService.generateThumbnail(
        internalUrl,
        thumbnailTimestamp,
      );
    } catch (err) {
      if (err instanceof InvalidMediaError) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }

    const thumbnailKey = `thumbnails/${channelId}/${videoId}/thumb.jpg`;
    await this.storageService.putObject(
      thumbnailKey,
      thumbnailBuffer,
      'image/jpeg',
    );

    video.duration_seconds = probeResult.durationSeconds;
    video.width = probeResult.width;
    video.height = probeResult.height;
    video.metadata = probeResult.metadata;
    video.thumbnail_key = thumbnailKey;
    video.file_size_bytes = String(head.contentLength);
    video.processing_error = null;
    video.status = VideoStatus.READY;
    await this.videoRepository.save(video);

    this.logger.log(
      `Video ${videoId} processed successfully (${probeResult.durationSeconds}s, ${probeResult.width}x${probeResult.height})`,
    );
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessingJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job?.data?.videoId) {
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;
    const isPermanent =
      error instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;

    if (!isPermanent) {
      this.logger.warn(
        `Transient failure on video ${job.data.videoId} (attempt ${job.attemptsMade}/${maxAttempts}): ${error.message}`,
      );
      return;
    }

    const sanitizedError = (error.message || 'Video processing failed').slice(
      0,
      500,
    );

    await this.videoRepository.update(
      { id: job.data.videoId },
      {
        status: VideoStatus.FAILED,
        processing_error: sanitizedError,
      },
    );

    this.logger.error(
      `Video ${job.data.videoId} marked as failed: ${sanitizedError}`,
    );
  }
}
