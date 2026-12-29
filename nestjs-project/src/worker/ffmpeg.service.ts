import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { VideoTechnicalMetadata } from '../videos/entities/video.entity';

const execFileAsync = promisify(execFile);

const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 120_000;
const THUMBNAIL_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export class InvalidMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMediaError';
  }
}

export interface VideoProbeResult {
  durationSeconds: number;
  width: number;
  height: number;
  metadata: VideoTechnicalMetadata;
}

interface RawFfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
}

interface RawFfprobeFormat {
  duration?: string;
  bit_rate?: string;
  format_name?: string;
}

interface RawFfprobeOutput {
  streams?: RawFfprobeStream[];
  format?: RawFfprobeFormat;
}

export function parseFrameRate(raw?: string): number | null {
  if (!raw || raw === '0/0') return null;
  if (raw.includes('/')) {
    const [numStr, denStr] = raw.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
      return null;
    }
    return Math.round((num / den) * 100) / 100;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.round(value * 100) / 100
    : null;
}

export function parseFfprobeOutput(rawJson: string): VideoProbeResult {
  let parsed: RawFfprobeOutput;
  try {
    parsed = JSON.parse(rawJson) as RawFfprobeOutput;
  } catch {
    throw new InvalidMediaError('Failed to parse ffprobe metadata output');
  }

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  if (!videoStream) {
    throw new InvalidMediaError(
      'Uploaded file does not contain a valid video stream',
    );
  }

  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const rawDuration = parsed.format?.duration ?? videoStream.duration;
  const duration = Number(rawDuration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new InvalidMediaError('Could not determine valid video duration');
  }

  const width = Number(videoStream.width);
  const height = Number(videoStream.height);
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    throw new InvalidMediaError('Could not determine valid video dimensions');
  }

  const rawBitrate = parsed.format?.bit_rate
    ? Number(parsed.format.bit_rate)
    : null;
  const bitrate =
    rawBitrate !== null && Number.isFinite(rawBitrate) && rawBitrate > 0
      ? Math.round(rawBitrate)
      : null;

  return {
    durationSeconds: Math.round(duration * 1000) / 1000,
    width,
    height,
    metadata: {
      videoCodec: videoStream.codec_name ?? null,
      audioCodec: audioStream?.codec_name ?? null,
      fps:
        parseFrameRate(videoStream.avg_frame_rate) ??
        parseFrameRate(videoStream.r_frame_rate),
      bitrate,
      formatName: parsed.format?.format_name ?? null,
    },
  };
}

@Injectable()
export class FfmpegService {
  async probe(inputUrl: string): Promise<VideoProbeResult> {
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          inputUrl,
        ],
        {
          timeout: FFPROBE_TIMEOUT_MS,
          maxBuffer: 5 * 1024 * 1024,
        },
      );

      return parseFfprobeOutput(stdout);
    } catch (err) {
      if (err instanceof InvalidMediaError) {
        throw err;
      }
      const stderr = (err as { stderr?: string })?.stderr ?? '';
      if (
        /Invalid data found|moov atom not found|Invalid argument|End of file/i.test(
          stderr,
        )
      ) {
        throw new InvalidMediaError(
          'Uploaded file is corrupted or not a supported video container',
        );
      }
      throw err;
    }
  }

  async generateThumbnail(
    inputUrl: string,
    timestampSeconds: number,
  ): Promise<Buffer> {
    const safeTimestamp = Math.max(0, timestampSeconds);
    const buffer = await this.captureFrame(inputUrl, safeTimestamp);
    if (buffer.length > 0) {
      return buffer;
    }

    if (safeTimestamp > 0) {
      const fallback = await this.captureFrame(inputUrl, 0);
      if (fallback.length > 0) {
        return fallback;
      }
    }

    throw new InvalidMediaError(
      'Unable to extract thumbnail frame from video file',
    );
  }

  private async captureFrame(
    inputUrl: string,
    timestampSeconds: number,
  ): Promise<Buffer> {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(timestampSeconds),
        '-i',
        inputUrl,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ],
      {
        encoding: 'buffer',
        timeout: FFMPEG_TIMEOUT_MS,
        maxBuffer: THUMBNAIL_MAX_BUFFER_BYTES,
      },
    );

    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  }
}
