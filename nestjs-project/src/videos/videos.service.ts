import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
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
import queueConfig from '../config/queue.config';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { RequestPartUrlsDto } from './dto/request-part-urls.dto';
import {
  InitiateUploadResponse,
  RequestPartUrlsResponse,
  UploadCompleteResponse,
  UploadStatusResponse,
  VideoDetailsResponse,
  VideoDownloadResponse,
  VideoStreamResponse,
  VideoThumbnailResponse,
} from './dto/video-responses.dto';
import { VideoStatus } from './entities/video-status.enum';
import { Video } from './entities/video.entity';
import {
  calculateMultipartConfig,
  deriveTitleFromFilename,
  generateVideoSlug,
  resolveVideoExtension,
  sanitizeDownloadFilename,
} from './utils/short-id.util';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  SLUG_GENERATION_MAX_RETRIES,
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_ATTEMPTS,
  VIDEO_PROCESSING_BACKOFF_MS,
  VIDEO_PROCESSING_QUEUE,
  VideoProcessingJobData,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';

function isSlugUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = err as unknown as { code?: string; detail?: string };
  return (
    driverError.code === PG_UNIQUE_VIOLATION &&
    typeof driverError.detail === 'string' &&
    driverError.detail.includes('slug')
  );
}

@Injectable()
export class VideosService {
  private readonly maxFileSizeBytes: number;

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue<VideoProcessingJobData>,
    @Inject(queueConfig.KEY)
    qConfig: ConfigType<typeof queueConfig>,
  ) {
    this.maxFileSizeBytes = qConfig.videoMaxFileSizeBytes;
  }

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponse> {
    const normalizedMime = dto.mimeType.trim().toLowerCase();
    if (!ALLOWED_VIDEO_MIME_TYPES.has(normalizedMime)) {
      throw new VideoUnsupportedFormatException(dto.mimeType);
    }

    if (dto.fileSizeBytes > this.maxFileSizeBytes) {
      throw new VideoFileTooLargeException(this.maxFileSizeBytes);
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    const { partSize, totalParts } = calculateMultipartConfig(
      dto.fileSizeBytes,
    );
    const title = dto.title?.trim()
      ? dto.title.trim()
      : deriveTitleFromFilename(dto.filename);
    const ext = resolveVideoExtension(normalizedMime, dto.filename);

    const savedVideo = await this.createDraftWithUniqueSlug({
      channelId: channel.id,
      title,
      originalFilename: dto.filename.trim(),
      mimeType: normalizedMime,
      fileSizeBytes: String(dto.fileSizeBytes),
      ext,
    });

    const storageKey = `videos/${channel.id}/${savedVideo.id}/source.${ext}`;
    savedVideo.storage_key = storageKey;

    let uploadId: string;
    try {
      uploadId = await this.storageService.createMultipartUpload(
        storageKey,
        normalizedMime,
      );
    } catch (err) {
      await this.videoRepository.delete({ id: savedVideo.id });
      throw err;
    }

    savedVideo.upload_id = uploadId;
    await this.videoRepository.save(savedVideo);

    return {
      videoId: savedVideo.id,
      slug: savedVideo.slug,
      title: savedVideo.title,
      status: savedVideo.status,
      uploadId,
      partSize,
      totalParts,
    };
  }

  async getUploadPartUrls(
    userId: string,
    videoId: string,
    dto: RequestPartUrlsDto,
  ): Promise<RequestPartUrlsResponse> {
    const video = await this.loadOwnedVideo(userId, videoId);
    this.assertDraftWithUploadId(video);

    const { totalParts } = calculateMultipartConfig(
      Number(video.file_size_bytes),
    );
    const outOfRange = dto.partNumbers.find((n) => n > totalParts);
    if (outOfRange !== undefined) {
      throw new VideoUploadIncompleteException(
        `Requested part number ${outOfRange} exceeds total parts (${totalParts})`,
      );
    }

    const parts = await Promise.all(
      dto.partNumbers.map(async (partNumber) => {
        const signed = await this.storageService.getPresignedPartUrl(
          video.storage_key,
          video.upload_id!,
          partNumber,
        );
        return {
          partNumber,
          url: signed.url,
          expiresAt: signed.expiresAt,
        };
      }),
    );

    return {
      videoId: video.id,
      uploadId: video.upload_id!,
      parts,
    };
  }

  async getUploadStatus(
    userId: string,
    videoId: string,
  ): Promise<UploadStatusResponse> {
    const video = await this.loadOwnedVideo(userId, videoId);
    this.assertDraftWithUploadId(video);

    const uploadedParts = await this.storageService.listUploadedParts(
      video.storage_key,
      video.upload_id!,
    );

    return {
      videoId: video.id,
      status: video.status,
      uploadId: video.upload_id!,
      uploadedParts,
    };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<UploadCompleteResponse> {
    const video = await this.loadOwnedVideo(userId, videoId);
    this.assertDraftWithUploadId(video);

    try {
      await this.storageService.completeMultipartUpload(
        video.storage_key,
        video.upload_id!,
        dto.parts,
      );
    } catch {
      throw new VideoUploadIncompleteException();
    }

    const head = await this.storageService.headObject(video.storage_key);
    if (!head || head.contentLength <= 0) {
      throw new VideoUploadIncompleteException(
        'Uploaded video object was not found in storage after completion',
      );
    }

    if (head.contentLength > this.maxFileSizeBytes) {
      await this.storageService
        .deleteObject(video.storage_key)
        .catch(() => undefined);
      throw new VideoFileTooLargeException(this.maxFileSizeBytes);
    }

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    video.file_size_bytes = String(head.contentLength);
    video.processing_error = null;
    await this.videoRepository.save(video);

    await this.enqueueProcessingJob(video);

    return {
      videoId: video.id,
      slug: video.slug,
      status: video.status,
    };
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.loadOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoUploadInvalidStateException(
        'Only draft uploads can be aborted',
      );
    }

    if (video.upload_id) {
      await this.storageService
        .abortMultipartUpload(video.storage_key, video.upload_id)
        .catch(() => undefined);
    }

    await this.videoRepository.delete({ id: video.id });
  }

  async findBySlug(
    slug: string,
    viewerUserId?: string,
  ): Promise<VideoDetailsResponse> {
    const video = await this.loadVisibleVideoBySlug(slug, viewerUserId);
    return {
      id: video.id,
      slug: video.slug,
      channelId: video.channel_id,
      title: video.title,
      status: video.status,
      mimeType: video.mime_type,
      fileSizeBytes: Number(video.file_size_bytes),
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      metadata: video.metadata,
      processingError: video.processing_error,
      createdAt: video.created_at.toISOString(),
      updatedAt: video.updated_at.toISOString(),
    };
  }

  async getStreamUrl(
    slug: string,
    viewerUserId?: string,
  ): Promise<VideoStreamResponse> {
    const video = await this.loadVisibleVideoBySlug(slug, viewerUserId);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }

    const signed = await this.storageService.getPresignedGetUrl(
      video.storage_key,
    );

    return {
      url: signed.url,
      expiresAt: signed.expiresAt,
      contentType: video.mime_type,
      fileSizeBytes: Number(video.file_size_bytes),
    };
  }

  async getDownloadUrl(
    slug: string,
    viewerUserId?: string,
  ): Promise<VideoDownloadResponse> {
    const video = await this.loadVisibleVideoBySlug(slug, viewerUserId);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }

    const filename = sanitizeDownloadFilename(
      video.title,
      video.mime_type,
      video.original_filename,
    );
    const signed = await this.storageService.getPresignedGetUrl(
      video.storage_key,
      {
        responseContentDisposition: `attachment; filename="${filename}"`,
      },
    );

    return {
      url: signed.url,
      expiresAt: signed.expiresAt,
      filename,
      contentType: video.mime_type,
      fileSizeBytes: Number(video.file_size_bytes),
    };
  }

  async getThumbnailUrl(
    slug: string,
    viewerUserId?: string,
  ): Promise<VideoThumbnailResponse> {
    const video = await this.loadVisibleVideoBySlug(slug, viewerUserId);
    if (video.status !== VideoStatus.READY || !video.thumbnail_key) {
      throw new VideoNotReadyException();
    }

    const signed = await this.storageService.getPresignedGetUrl(
      video.thumbnail_key,
    );

    return {
      url: signed.url,
      expiresAt: signed.expiresAt,
      contentType: 'image/jpeg',
    };
  }

  async reprocessVideo(
    userId: string,
    videoId: string,
  ): Promise<UploadCompleteResponse> {
    const video = await this.loadOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.FAILED) {
      throw new VideoUploadInvalidStateException(
        'Only failed videos can be reprocessed',
      );
    }

    const head = await this.storageService.headObject(video.storage_key);
    if (!head) {
      throw new VideoUploadIncompleteException(
        'Original video file is missing in storage and cannot be reprocessed',
      );
    }

    video.status = VideoStatus.PROCESSING;
    video.processing_error = null;
    await this.videoRepository.save(video);

    await this.enqueueProcessingJob(video);

    return {
      videoId: video.id,
      slug: video.slug,
      status: video.status,
    };
  }

  private async loadVisibleVideoBySlug(
    slug: string,
    viewerUserId?: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({ where: { slug } });
    if (!video) {
      throw new VideoNotFoundException();
    }

    if (video.status === VideoStatus.READY) {
      return video;
    }

    if (!viewerUserId) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(viewerUserId);
    if (!channel || channel.id !== video.channel_id) {
      throw new VideoNotFoundException();
    }

    return video;
  }

  protected async enqueueProcessingJob(video: Video): Promise<void> {
    await this.videoQueue.add(
      VIDEO_PROCESS_JOB,
      {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
      },
      {
        jobId: `video-${video.id}-${Date.now()}`,
        attempts: VIDEO_PROCESSING_ATTEMPTS,
        backoff: {
          type: 'exponential',
          delay: VIDEO_PROCESSING_BACKOFF_MS,
        },
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    );
  }

  protected async loadOwnedVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const [video, channel] = await Promise.all([
      this.videoRepository.findOne({ where: { id: videoId } }),
      this.channelsService.findByUserId(userId),
    ]);

    if (!video) {
      throw new VideoNotFoundException();
    }

    if (!channel || video.channel_id !== channel.id) {
      throw new VideoAccessDeniedException();
    }

    return video;
  }

  private assertDraftWithUploadId(video: Video): void {
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new VideoUploadInvalidStateException(
        'Video upload is not in an active draft state',
      );
    }
  }

  private async createDraftWithUniqueSlug(params: {
    channelId: string;
    title: string;
    originalFilename: string;
    mimeType: string;
    fileSizeBytes: string;
    ext: string;
  }): Promise<Video> {
    for (let attempt = 0; attempt < SLUG_GENERATION_MAX_RETRIES; attempt++) {
      const slug = generateVideoSlug();
      const draft = this.videoRepository.create({
        channel_id: params.channelId,
        slug,
        title: params.title,
        status: VideoStatus.DRAFT,
        original_filename: params.originalFilename,
        mime_type: params.mimeType,
        file_size_bytes: params.fileSizeBytes,
        storage_key: `videos/${params.channelId}/pending.${params.ext}`,
        thumbnail_key: null,
        upload_id: null,
        duration_seconds: null,
        width: null,
        height: null,
        metadata: null,
        processing_error: null,
      });

      try {
        return await this.videoRepository.save(draft);
      } catch (err) {
        if (isSlugUniqueViolation(err)) {
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      'Unique video slug could not be generated after maximum retries',
    );
  }
}
