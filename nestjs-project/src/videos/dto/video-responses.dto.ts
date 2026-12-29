import { VideoStatus } from '../entities/video-status.enum';
import { VideoTechnicalMetadata } from '../entities/video.entity';
import { UploadedPartInfo } from '../../storage/storage.types';

export interface InitiateUploadResponse {
  videoId: string;
  slug: string;
  title: string;
  status: VideoStatus;
  uploadId: string;
  partSize: number;
  totalParts: number;
}

export interface PresignedPartUrlItem {
  partNumber: number;
  url: string;
  expiresAt: string;
}

export interface RequestPartUrlsResponse {
  videoId: string;
  uploadId: string;
  parts: PresignedPartUrlItem[];
}

export interface UploadStatusResponse {
  videoId: string;
  status: VideoStatus;
  uploadId: string;
  uploadedParts: UploadedPartInfo[];
}

export interface UploadCompleteResponse {
  videoId: string;
  slug: string;
  status: VideoStatus;
}

export interface VideoDetailsResponse {
  id: string;
  slug: string;
  channelId: string;
  title: string;
  status: VideoStatus;
  mimeType: string;
  fileSizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  metadata: VideoTechnicalMetadata | null;
  processingError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VideoStreamResponse {
  url: string;
  expiresAt: string;
  contentType: string;
  fileSizeBytes: number;
}

export interface VideoDownloadResponse {
  url: string;
  expiresAt: string;
  filename: string;
  contentType: string;
  fileSizeBytes: number;
}

export interface VideoThumbnailResponse {
  url: string;
  expiresAt: string;
  contentType: string;
}
