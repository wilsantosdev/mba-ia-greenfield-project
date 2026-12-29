export interface CompletedPartInput {
  partNumber: number;
  etag: string;
}

export interface UploadedPartInfo {
  partNumber: number;
  etag: string;
  size: number;
}

export interface ObjectHeadInfo {
  contentLength: number;
  contentType?: string;
  etag?: string;
}

export interface PresignedUrlResult {
  url: string;
  expiresAt: string;
}

export interface PresignedGetOptions {
  expiresInSeconds?: number;
  responseContentDisposition?: string;
  internal?: boolean;
}
