import { randomBytes } from 'node:crypto';
import {
  DEFAULT_PART_SIZE_BYTES,
  MAX_MULTIPART_PARTS,
  MIME_TYPE_TO_EXTENSION,
  MIN_MULTIPART_SIZE_BYTES,
  SHORT_ID_LENGTH,
} from '../videos.constants';

const URL_SAFE_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function generateVideoSlug(length = SHORT_ID_LENGTH): string {
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i++) {
    // 64-character alphabet maps uniformly via bitmask 0x3f (no modulo bias)
    result += URL_SAFE_ALPHABET[bytes[i] & 0x3f];
  }
  return result;
}

export interface MultipartPlan {
  partSize: number;
  totalParts: number;
}

export function calculateMultipartConfig(fileSizeBytes: number): MultipartPlan {
  if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
    throw new Error('fileSizeBytes must be a positive number');
  }

  let partSize = DEFAULT_PART_SIZE_BYTES;
  const minPartSizeForLimit = Math.ceil(fileSizeBytes / MAX_MULTIPART_PARTS);

  if (minPartSizeForLimit > partSize) {
    // Round up to nearest MiB boundary
    const mib = 1024 * 1024;
    partSize = Math.ceil(minPartSizeForLimit / mib) * mib;
  }

  if (partSize < MIN_MULTIPART_SIZE_BYTES) {
    partSize = MIN_MULTIPART_SIZE_BYTES;
  }

  const totalParts = Math.max(1, Math.ceil(fileSizeBytes / partSize));
  return { partSize, totalParts };
}

export function resolveVideoExtension(
  mimeType: string,
  originalFilename: string,
): string {
  const fromMime = MIME_TYPE_TO_EXTENSION[mimeType.toLowerCase()];
  if (fromMime) {
    return fromMime;
  }
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(originalFilename.trim());
  return match ? match[1].toLowerCase() : 'mp4';
}

export function deriveTitleFromFilename(filename: string): string {
  const trimmed = filename.trim();
  const withoutPath = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const stem = withoutPath.replace(/\.[^.]+$/, '').trim();
  const normalized = (stem || 'Untitled Video').slice(0, 150);
  return normalized;
}

export function sanitizeDownloadFilename(
  title: string,
  mimeType: string,
  originalFilename: string,
): string {
  const ext = resolveVideoExtension(mimeType, originalFilename);
  const safeBase =
    title
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 100) || 'video';
  return `${safeBase}.${ext}`;
}
