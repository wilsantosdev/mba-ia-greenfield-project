---
libs:
  "@nestjs/bullmq":
    version: "^11.0.4"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-12-29T14:34:00-03:00"
  "bullmq":
    version: "^5.70.0"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-29T14:34:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1198.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-29T14:35:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1198.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-29T14:35:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-29T19:03:41-03:00"
---

# Library References — phase-03-videos

Cached Context7 excerpts for libraries decided in Phase 03. All APIs verified against official docs via Context7 (`ctx7`) and npm peerDependencies for NestJS 11 (`@nestjs/core@^11.0.1`).

---

## @nestjs/bullmq

**Version line:** `^11.0.4` (NestJS 11 CommonJS-compatible line; v12 publishes ESM-only `dist/index.js` which conflicts with CommonJS `ts-jest`).
**Decided in:** `phase-03-videos/TD-01`.
**Context7 ID:** `/nestjs/bull`.

### 1. Root & Queue Registration

```typescript
import { BullModule } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';

BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: {
      host: cfg.redisHost,
      port: cfg.redisPort,
      ...(cfg.redisPassword ? { password: cfg.redisPassword } : {}),
    },
  }),
});

BullModule.registerQueue({
  name: VIDEO_PROCESSING_QUEUE,
});
```

### 2. Producer (`@InjectQueue`)

```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

constructor(
  @InjectQueue(VIDEO_PROCESSING_QUEUE)
  private readonly videoQueue: Queue<VideoProcessingJobData>,
) {}

await this.videoQueue.add('process-video', payload, {
  jobId: `video-${video.id}`,
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
  removeOnComplete: 100,
  removeOnFail: 500,
});
```

### 3. Consumer (`@Processor`, `WorkerHost`, `@OnWorkerEvent`)

```typescript
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 2 })
export class VideoProcessingProcessor extends WorkerHost {
  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    // Process video job
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessingJobData> | undefined, err: Error) {
    // Called on each failed attempt; check job.attemptsMade >= (job.opts.attempts ?? 1)
  }
}
```

---

## bullmq

**Version line:** `^5.70.0`.
**Decided in:** `phase-03-videos/TD-01`, `phase-03-videos/TD-07`.
**Context7 ID:** `/taskforcesh/bullmq`.

### Retries, Backoff, and `UnrecoverableError`

- Retries require `attempts` > 1 and `backoff: { type: 'exponential', delay: <ms> }`.
- Throw `UnrecoverableError` (imported from `'bullmq'`) for permanent errors (e.g., corrupted/non-video media file, video record deleted) so BullMQ immediately moves the job to `failed` without consuming remaining retry attempts.

```typescript
import { UnrecoverableError } from 'bullmq';

if (!hasVideoStream) {
  throw new UnrecoverableError('Uploaded file does not contain a valid video stream');
}
```

---

## @aws-sdk/client-s3

**Version line:** `^3.1198.0`.
**Decided in:** `phase-03-videos/TD-02`, `phase-03-videos/TD-03`, `phase-03-videos/TD-06`.
**Context7 ID:** `/aws/aws-sdk-js-v3`.

### 1. S3Client Configuration for MinIO / S3-Compatible Storage

Critical for AWS SDK v3.729+ with MinIO and browser presigned uploads (issue #6810): set `forcePathStyle: true` and `requestChecksumCalculation: 'WHEN_REQUIRED'` + `responseChecksumValidation: 'WHEN_REQUIRED'` so presigned `UploadPartCommand` URLs do not inject automatic `x-amz-checksum-crc32` headers that fail unsigned clients.

```typescript
import { S3Client } from '@aws-sdk/client-s3';

const client = new S3Client({
  endpoint: cfg.endpoint, // e.g., 'http://minio:9000'
  region: cfg.region,     // e.g., 'us-east-1'
  forcePathStyle: cfg.forcePathStyle, // true for MinIO
  credentials: {
    accessKeyId: cfg.accessKey,
    secretAccessKey: cfg.secretKey,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
```

### 2. Multipart Upload & Object Commands

```typescript
import {
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

// Initiate
const { UploadId } = await client.send(
  new CreateMultipartUploadCommand({
    Bucket: bucket,
    Key: key,
    ContentType: contentType,
  }),
);

// List uploaded parts (for resumability)
const { Parts } = await client.send(
  new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
);

// Complete (Parts must be sorted by PartNumber ascending)
await client.send(
  new CompleteMultipartUploadCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
    },
  }),
);

// Abort
await client.send(
  new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
);
```

---

## @aws-sdk/s3-request-presigner

**Version line:** `^3.1198.0`.
**Decided in:** `phase-03-videos/TD-02`, `phase-03-videos/TD-03`, `phase-03-videos/TD-06`.
**Context7 ID:** `/aws/aws-sdk-js-v3`.

### Presigned Part Upload & Presigned GET (Streaming / Download)

`getSignedUrl` defaults `expiresIn` to `900` seconds if omitted. Use `publicClient` (configured with `STORAGE_PUBLIC_ENDPOINT`) for URLs returned to clients, and `internalClient` (`STORAGE_ENDPOINT`) for URLs consumed inside Docker by `video-worker`.

```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { UploadPartCommand, GetObjectCommand } from '@aws-sdk/client-s3';

// Presigned PUT URL for a multipart chunk
const partUrl = await getSignedUrl(
  publicClient,
  new UploadPartCommand({
    Bucket: bucket,
    Key: key,
    UploadId: uploadId,
    PartNumber: partNumber,
  }),
  { expiresIn: 3600 },
);

// Presigned GET URL for streaming (MinIO/S3 handles HTTP Range -> 206 Partial Content natively)
const streamUrl = await getSignedUrl(
  publicClient,
  new GetObjectCommand({ Bucket: bucket, Key: key }),
  { expiresIn: 3600 },
);

// Presigned GET URL for attachment download (overrides Content-Disposition in 200 OK response)
const downloadUrl = await getSignedUrl(
  publicClient,
  new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${safeFilename}"`,
  }),
  { expiresIn: 3600 },
);
```
