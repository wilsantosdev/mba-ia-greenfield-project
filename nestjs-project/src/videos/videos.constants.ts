export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_PROCESS_JOB = 'process-video';

export const ALLOWED_VIDEO_MIME_TYPES = new Set<string>([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
  'video/mpeg',
]);

export const MIME_TYPE_TO_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/mpeg': 'mpeg',
};

export const MIN_MULTIPART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (S3/MinIO minimum)
export const DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_MULTIPART_PARTS = 10000; // S3/MinIO maximum parts per upload
export const SHORT_ID_LENGTH = 11;
export const SLUG_GENERATION_MAX_RETRIES = 5;
export const VIDEO_PROCESSING_ATTEMPTS = 3;
export const VIDEO_PROCESSING_BACKOFF_MS = 2000;

export interface VideoProcessingJobData {
  videoId: string;
  channelId: string;
  storageKey: string;
}
