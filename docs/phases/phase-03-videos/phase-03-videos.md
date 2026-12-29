---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-29T13:56:55-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-29T19:03:41-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-29T19:04:44-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-29T19:04:44-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend pipeline for uploading videos up to 10GB without blocking the API, automatic draft pre-registration, asynchronous background processing via Redis/BullMQ and a standalone FFmpeg/ffprobe worker container (extracting duration, technical metadata, and generating a thumbnail frame), unique short URLs, streaming via S3/MinIO presigned GET URLs (HTTP Range `206 Partial Content`), and video download.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces (`storage`, `queue`), and Docker Compose Infrastructure

**Description:** Install Phase 03 production dependencies (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@nestjs/bullmq`, `bullmq`), create `storage` and `queue` config namespaces following Phase 01 `registerAs` + Joi validation conventions (`phase-03-videos/TD-08`), add `minio`, `minio-init`, `redis`, and `video-worker` services to `nestjs-project/compose.yaml`, and install `ffmpeg` in `Dockerfile.dev` and `Dockerfile.worker`.

**Technical actions:**

- Install dependencies in `nestjs-project/`: `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`, `@nestjs/bullmq@^11.0.4`, `bullmq@^5.70.0` (per `phase-03-videos/TD-01`, `TD-02`, `TD-03`).
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_ENDPOINT`, `STORAGE_PUBLIC_ENDPOINT` (fallback to `STORAGE_ENDPOINT`), `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_FORCE_PATH_STYLE`, `STORAGE_PRESIGNED_UPLOAD_EXPIRATION_SECONDS`, `STORAGE_PRESIGNED_READ_EXPIRATION_SECONDS`.
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `VIDEO_QUEUE_CONCURRENCY`, `VIDEO_MAX_FILE_SIZE_BYTES` (default `10737418240` = 10 GiB).
- Update `src/config/env.validation.ts` — add Joi validation for all new storage and queue env vars with safe Compose defaults (`STORAGE_ENDPOINT=http://minio:9000`, `REDIS_HOST=redis`). Update `nestjs-project/.env.example` and `.env`.
- Register `storageConfig` and `queueConfig` in `AppModule` (`ConfigModule.forRoot({ load: [...] })`).
- Update `nestjs-project/Dockerfile.dev` to install `ffmpeg` (provides both `ffmpeg` and `ffprobe` for tests inside `nestjs-api`).
- Create `nestjs-project/Dockerfile.worker` (Node 25 slim + `ffmpeg`, `WORKDIR /home/node/app`, `USER node`, running `npm run worker:dev`). Add `worker:dev` and `worker:prod` scripts to `nestjs-project/package.json`.
- Update `nestjs-project/compose.yaml` to add:
  - `minio` (`minio/minio`, ports `9000:9000` and `9001:9001`, healthcheck)
  - `minio-init` (`minio/mc`, creates default bucket `streamtube-videos` idempotently via `mc mb --ignore-existing`)
  - `redis` (`redis:7-alpine`, port `6379:6379`, healthcheck `redis-cli ping`)
  - `video-worker` (built from `Dockerfile.worker`, depends on `db`, `redis`, `minio`, `minio-init`)
  - Update `nestjs-api` `depends_on` to include `redis` and `minio`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Updated to verify new storage & queue defaults and required env vars (`STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`) |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d --build` starts `nestjs-api`, `db`, `mailpit`, `minio`, `redis`, and `video-worker` cleanly, and `minio-init` creates the `streamtube-videos` bucket.
- `ffmpeg -version` and `ffprobe -version` execute cleanly inside both `nestjs-api` and `video-worker`.
- Existing Phase 01–02 test suite stays 100% green.

---

### SI-03.2 — Video Entity and `CreateVideos` Migration

**Description:** Create the `Video` TypeORM entity linked to `Channel`, define the `VideoStatus` enum (`draft`, `processing`, `ready`, `failed`), generate and verify the `CreateVideos` migration, and extend `migrations.integration-spec.ts` + `cleanAllTables`.

**Technical actions:**

- Create `src/videos/entities/video-status.enum.ts` exporting `VideoStatus` (`DRAFT = 'draft'`, `PROCESSING = 'processing'`, `READY = 'ready'`, `FAILED = 'failed'`).
- Create `src/videos/entities/video.entity.ts` matching `### Data Model → #### Video`: `@Entity('videos')` with `id` (uuid PK), `channel_id` (uuid FK → `channels.id`, `ON DELETE CASCADE`, indexed), `slug` (varchar(16), unique), `title` (varchar(150)), `status` (enum `VideoStatus`, default `draft`, indexed), `original_filename` (varchar(255)), `mime_type` (varchar(100)), `file_size_bytes` (bigint — stored as string in PG driver, mapped cleanly for up to 10GB), `storage_key` (varchar(500)), `thumbnail_key` (varchar(500), nullable), `upload_id` (varchar(255), nullable), `duration_seconds` (double precision, nullable), `width` (int, nullable), `height` (int, nullable), `metadata` (jsonb, nullable), `processing_error` (text, nullable), `created_at`, `updated_at`.
- Add `@OneToMany(() => Video, (video) => video.channel)` relation to `src/channels/entities/channel.entity.ts`.
- Create/generate migration `src/database/migrations/<timestamp>-CreateVideos.ts` creating the `videos_status_enum` type, `videos` table, FK to `channels(id)` (`ON DELETE CASCADE`), unique index on `slug`, and indexes on `channel_id` and `status`.
- Update `src/test/create-test-data-source.ts` (`cleanAllTables` deletes `videos` before `channels`) and `src/database/migrations.integration-spec.ts` to include `Video` and `CreateVideos`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique `slug` constraint, `channel_id` FK & cascade delete, `status` default `'draft'`, `bigint` stores 10 GiB (`10737418240`), nullable metadata/thumbnail/error columns |
| `src/database/migrations.integration-spec.ts` | Integration | Applies all 3 migrations including `videos` and reverts `CreateVideos` cleanly |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with all columns, FK, unique slug index, and enum type.
- `npm run migration:revert` drops the `videos` table and enum type cleanly.
- Inserting a video with `file_size_bytes = '10737418240'` (10 GiB) succeeds without integer overflow.

---

### SI-03.3 — `StorageModule` (S3/MinIO Adapter with Dual-Endpoint Presigning)

**Description:** Implement `StorageModule` and `StorageService` encapsulating all `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` operations (`phase-03-videos/TD-03`), using dual `S3Client` instances (`STORAGE_ENDPOINT` for internal calls/worker + `STORAGE_PUBLIC_ENDPOINT` for client-facing presigned URLs) and `requestChecksumCalculation: 'WHEN_REQUIRED'`.

**Technical actions:**

- Create `src/storage/storage.types.ts` with typed interfaces (`CompletedPartInput`, `UploadedPartInfo`, `ObjectHeadInfo`, `PresignedUrlResult`).
- Create `src/storage/storage.service.ts` implementing:
  - `createMultipartUpload(key, contentType): Promise<string>` (`CreateMultipartUploadCommand`)
  - `getPresignedPartUrl(key, uploadId, partNumber, expiresInSeconds?): Promise<PresignedUrlResult>` (`UploadPartCommand` signed via `publicClient`)
  - `listUploadedParts(key, uploadId): Promise<UploadedPartInfo[]>` (`ListPartsCommand` handling pagination via `NextPartNumberMarker`)
  - `completeMultipartUpload(key, uploadId, parts): Promise<void>` (`CompleteMultipartUploadCommand`, sorting parts ascending by `partNumber`)
  - `abortMultipartUpload(key, uploadId): Promise<void>` (`AbortMultipartUploadCommand`)
  - `getPresignedGetUrl(key, options?: { expiresInSeconds?: number; responseContentDisposition?: string; internal?: boolean }): Promise<PresignedUrlResult>` (`GetObjectCommand`, using `internalClient` when `internal: true` and `publicClient` otherwise)
  - `putObject(key, body, contentType): Promise<void>` (`PutObjectCommand`)
  - `headObject(key): Promise<ObjectHeadInfo | null>` (`HeadObjectCommand`, returning `null` on `NotFound`/404)
  - `deleteObject(key): Promise<void>` (`DeleteObjectCommand`)
  - `ensureBucketExists(): Promise<void>` (idempotent helper using `HeadBucketCommand` + `CreateBucketCommand` for test/dev resilience)
- Create `src/storage/storage.module.ts` exporting `StorageService`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with `storageConfig` injection |
| `src/storage/storage.service.spec.ts` | Unit | Dual-client routing (`internal: true` vs public), `parts` ascending sort before `CompleteMultipartUpload`, `headObject` 404 → `null` |
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO round-trip: multipart initiate → HTTP `PUT` via presigned part URL → `listUploadedParts` → `completeMultipartUpload` → `headObject` → presigned GET with `Range: bytes=0-15` returning `206 Partial Content` → presigned download with `Content-Disposition: attachment` → `abortMultipartUpload` → `deleteObject` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- All S3 multipart and presigned GET operations succeed against the real `minio` container in Docker.
- HTTP `Range` request against a generated presigned GET URL returns `206 Partial Content` with valid `Content-Range` and `Accept-Ranges: bytes`.
- HTTP `GET` against a download presigned URL returns `Content-Disposition: attachment; filename="..."`.

---

### SI-03.4 — Domain Exceptions, Short-ID Utility, Channel Lookup, Optional Public Auth, and `VideosModule` Wiring

**Description:** Add Phase 03 domain exceptions (`### Error Catalog`), implement the 11-char URL-safe `slug` generator (`phase-03-videos/TD-05`) and multipart part-size calculator, add `ChannelsService.findByUserId`, extend `JwtAuthGuard` with optional Bearer parsing on `@Public()` routes (`phase-03-videos/TD-07`), and wire `BullModule.forRootAsync` + `VideosModule`.

**Technical actions:**

- Extend `src/common/exceptions/domain.exception.ts` with all Phase 03 exceptions from `### Error Catalog`: `VideoNotFoundException`, `VideoAccessDeniedException`, `VideoUploadInvalidStateException`, `VideoFileTooLargeException`, `VideoUnsupportedFormatException`, `VideoNotReadyException`, `VideoUploadIncompleteException`, `ChannelNotFoundException`.
- Create `src/videos/videos.constants.ts` (`VIDEO_PROCESSING_QUEUE = 'video-processing'`, `VIDEO_PROCESS_JOB = 'process-video'`, `ALLOWED_VIDEO_MIME_TYPES`, `MIN_MULTIPART_SIZE_BYTES = 5 * 1024 * 1024`, `MAX_MULTIPART_PARTS = 10000`, `DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024`, `SHORT_ID_LENGTH = 11`).
- Create `src/videos/utils/short-id.util.ts` (`generateVideoSlug(): string` using `crypto.randomBytes`, `calculateMultipartConfig(fileSizeBytes: number): { partSize: number; totalParts: number }`, `sanitizeDownloadFilename(title: string, originalFilename: string): string`).
- Extend `src/channels/channels.service.ts` with `findByUserId(userId: string): Promise<Channel | null>` and ensure `ChannelsModule` exports `ChannelsService`.
- Update `src/auth/guards/jwt-auth.guard.ts`: when `isPublic` is `true` and `Authorization: Bearer <token>` is present, attempt `jwtService.verifyAsync` in a `try/catch` to attach `request.user` (silently ignoring invalid/expired tokens so anonymous access is never blocked).
- Register `BullModule.forRootAsync` in `AppModule` using `queueConfig.KEY`.
- Create `src/videos/videos.module.ts` importing `TypeOrmModule.forFeature([Video])`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, `StorageModule`, `ChannelsModule`, and register `VideosModule` in `AppModule`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/utils/short-id.util.spec.ts` | Unit | 11-char URL-safe slug format & randomness, `calculateMultipartConfig` across 1MB, 50MB, 5GB, and 10 GiB (`totalParts <= 10000`, `partSize >= 5MB`), filename sanitization |
| `src/auth/guards/jwt-auth.guard.spec.ts` | Unit | `@Public()` passes without token, attaches `request.user` with valid Bearer token, ignores invalid token without throwing |
| `src/channels/channels.service.integration-spec.ts` | Integration | `findByUserId` returns user's channel or `null` |
| `src/videos/videos.module.spec.ts` | Unit | `VideosModule` compiles with DI wiring |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- `calculateMultipartConfig(10 * 1024 * 1024 * 1024)` returns `partSize >= 5 MiB` and `totalParts <= 10000`.
- `@Public()` endpoints receive `user` when a valid JWT is provided and `undefined` otherwise.
- `VideosModule` compiles and boots cleanly inside `AppModule`.

---

### SI-03.5 — Multipart Upload Orchestration Endpoints (Initiate, Parts, Status, Complete, Abort)

**Description:** Implement the full 10GB-capable multipart upload workflow in `VideosService` and `VideosController` (`phase-03-videos/TD-02`, `TD-05`, `TD-07`), including draft pre-registration with unique slug retry, presigned part URL issuance, resumable part listing, upload completion with BullMQ enqueueing, and upload abort.

**Technical actions:**

- Create DTOs under `src/videos/dto/`:
  - `initiate-upload.dto.ts` (`title?`, `filename`, `mimeType`, `fileSizeBytes`)
  - `request-part-urls.dto.ts` (`partNumbers: number[]` — 1..10000, max 100 per call)
  - `complete-upload.dto.ts` (`parts: Array<{ partNumber: number; etag: string }>`)
  - Response DTOs / OpenAPI schemas for Swagger (`@ApiTags('videos')`, `@ApiBearerAuth('access-token')`, `ApiErrorEnvelope`).
- Implement upload methods in `src/videos/videos.service.ts`:
  - `initiateUpload(userId, dto)`: resolves user's channel via `ChannelsService.findByUserId`, validates `mimeType` against `ALLOWED_VIDEO_MIME_TYPES` and `fileSizeBytes` (`1 <= fileSizeBytes <= maxFileSizeBytes`, supporting 10 GiB), calculates `{ partSize, totalParts }`, persists `Video` in `draft` status with unique `slug` (with collision retry loop), calls `storageService.createMultipartUpload`, updates `upload_id`, and returns `{ videoId, slug, status: 'draft', uploadId, storageKey, partSize, totalParts }`. (Compensates by deleting draft if S3 initiate fails.)
  - `getUploadPartUrls(userId, videoId, dto)`: verifies ownership + `status === 'draft'` + `upload_id` present + part numbers within `1..totalParts`, returns presigned PUT URLs for each requested part.
  - `getUploadStatus(userId, videoId)`: verifies ownership + `status === 'draft'`, calls `storageService.listUploadedParts` to support resumable uploads, returns `{ videoId, status, uploadId, uploadedParts }`.
  - `completeUpload(userId, videoId, dto)`: verifies ownership + `status === 'draft'` + `upload_id`, calls `storageService.completeMultipartUpload`, verifies object exists via `headObject`, updates DB (`status = 'processing'`, `upload_id = null`, `file_size_bytes = actualSize`), and enqueues `VIDEO_PROCESS_JOB` on `VIDEO_PROCESSING_QUEUE` with `attempts: 3` + exponential backoff (`### Events/Messages`).
  - `abortUpload(userId, videoId)`: verifies ownership + `status === 'draft'`, calls `storageService.abortMultipartUpload` (if `upload_id` present), deletes draft record (returning `204 No Content`).
- Expose endpoints in `src/videos/videos.controller.ts` matching `### API Contracts`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | MIME rejection, >10GB rejection, 10GB acceptance, slug collision retry, ownership rejection, invalid-state transitions (`complete`/`abort`/`parts` on non-draft), BullMQ job enqueue payload & options |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real Postgres + MinIO + Redis: initiate draft → sign part → PUT part to MinIO → `getUploadStatus` lists uploaded part → `completeUpload` transitions `draft → processing` and enqueues real BullMQ job in Redis; `abortUpload` cleans up MinIO upload & DB row |

**Dependencies:** SI-03.4

**Acceptance criteria:**

- `POST /videos/uploads/initiate` creates a `draft` video with a unique 11-char `slug` and returns `uploadId`, `partSize`, and `totalParts`.
- `fileSizeBytes = 10737418240` (10 GiB) is accepted and stored in PostgreSQL; `10737418241` is rejected with `413 VIDEO_FILE_TOO_LARGE`.
- `POST /videos/:id/uploads/complete` assembles the object in MinIO, transitions DB status to `processing`, and adds a job to Redis queue `video-processing`.

---

### SI-03.6 — Video Worker (`src/worker.ts`, `FfmpegService`, `VideoProcessingProcessor`, `WorkerModule`)

**Description:** Build the standalone FFmpeg/ffprobe worker (`phase-03-videos/TD-04`) consuming the `video-processing` BullMQ queue, reading uploaded videos via internal presigned GET URLs (constant memory for 10GB files), extracting duration + metadata with `ffprobe`, generating a JPEG thumbnail frame with `ffmpeg`, uploading the thumbnail to MinIO, and updating PostgreSQL to `ready` or `failed`.

**Technical actions:**

- Create `src/worker/ffmpeg.service.ts`:
  - `probe(inputUrl: string): Promise<VideoProbeMetadata>` — runs `execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputUrl])` with timeout; parses JSON to extract `durationSeconds`, `width`, `height`, `videoCodec`, `audioCodec`, `fps`, `bitrate`, `formatName`, `sizeBytes`. Throws domain/unrecoverable error when no video stream is present or media is corrupt.
  - `generateThumbnail(inputUrl: string, timestampSeconds: number): Promise<Buffer>` — runs `execFile('ffmpeg', ['-y', '-ss', String(timestampSeconds), '-i', inputUrl, '-frames:v', '1', '-vf', 'scale=640:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 })` and returns JPEG bytes (with fallback retry at `0` seconds if seeking past last keyframe returns empty output).
- Create `src/worker/video-processing.processor.ts` extending `WorkerHost` with `@Processor(VIDEO_PROCESSING_QUEUE)`:
  - Loads `Video` by `videoId` (throws `UnrecoverableError` if missing).
  - Generates internal presigned GET URL (`internal: true`) for `video.storage_key`.
  - Runs `ffmpegService.probe(url)` → if file is invalid/corrupt, throws `UnrecoverableError`.
  - Computes thumbnail timestamp `Math.min(Math.max(duration * 0.1, 0), 5)` and runs `ffmpegService.generateThumbnail(url, timestamp)`.
  - Uploads JPEG buffer to `thumbnails/{channelId}/{videoId}/thumb.jpg` via `storageService.putObject`.
  - Updates `Video` in PostgreSQL: `duration_seconds`, `width`, `height`, `metadata`, `thumbnail_key`, `processing_error = null`, `status = VideoStatus.READY`.
  - Implements `@OnWorkerEvent('failed')` handler: when `error instanceof UnrecoverableError` or `job.attemptsMade >= (job.opts.attempts ?? 1)`, marks `video.status = VideoStatus.FAILED` and stores sanitized `processing_error`.
- Create `src/worker/worker.module.ts` importing `ConfigModule.forRoot`, `TypeOrmModule.forRootAsync`, `TypeOrmModule.forFeature([Video, Channel, User])`, `BullModule.forRootAsync`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`, `StorageModule`, and providing `FfmpegService` and `VideoProcessingProcessor`.
- Create `src/worker.ts` bootstrapping `NestFactory.createApplicationContext(WorkerModule)` with graceful shutdown hooks (`enableShutdownHooks()`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/ffmpeg.service.spec.ts` | Unit | `ffprobe` JSON parsing (valid video, audio-only rejection, fractional fps parsing like `30000/1001`) |
| `src/worker/video-processing.processor.spec.ts` | Unit | Happy path updates `ready` + thumbnail + metadata; permanent probe error throws `UnrecoverableError` and marks `failed`; transient error only marks `failed` after final attempt |
| `src/worker/worker.module.spec.ts` | Unit | `WorkerModule` compiles cleanly |
| `src/worker/video-processing.processor.integration-spec.ts` | Integration | Generates real synthetic MP4 via `ffmpeg -f lavfi -i testsrc=duration=2:size=640x360:rate=24`, uploads to real MinIO, executes processor end-to-end, verifies PostgreSQL row transitions `processing → ready` with `duration_seconds ≈ 2`, `width = 640`, `height = 360`, valid JPEG thumbnail in MinIO (magic bytes `FF D8 FF`); also tests corrupt non-video bytes marking status `failed` with `processing_error` |

**Dependencies:** SI-03.3, SI-03.4

**Acceptance criteria:**

- Running `video-worker` container connects to Redis, PostgreSQL, and MinIO and processes queued jobs automatically.
- Valid uploaded MP4 transitions from `processing` to `ready`, extracts accurate duration/resolution/codecs, and stores a valid JPEG thumbnail in MinIO.
- Invalid/corrupt uploaded file transitions to `failed` with a clear `processing_error` without infinite retries.

---

### SI-03.7 — Video Playback, Streaming (`Range` / `206`), Download, Thumbnail, and Reprocess Endpoints

**Description:** Implement public/owner-aware video retrieval, presigned streaming URL, presigned attachment download URL, presigned thumbnail URL, and owner reprocess endpoints (`phase-03-videos/TD-06`, `TD-07`).

**Technical actions:**

- Add read and reprocess methods in `src/videos/videos.service.ts`:
  - `findBySlug(slug, viewerUserId?)`: loads video by `slug`; if not found throws `VideoNotFoundException`; if `status !== 'ready'`, verifies viewer owns `video.channel_id` (otherwise throws `VideoNotFoundException` to avoid draft enumeration). Returns metadata + `channelId` + optional `thumbnailUrl` when `thumbnail_key` exists.
  - `getStreamUrl(slug, viewerUserId?)`: applies visibility check; if `status !== 'ready'` throws `VideoNotReadyException` (owner) or `VideoNotFoundException` (non-owner); returns presigned GET URL (`{ url, expiresAt, contentType, fileSizeBytes }`).
  - `getDownloadUrl(slug, viewerUserId?)`: applies visibility check; requires `status === 'ready'`; sanitizes filename and returns presigned GET URL with `ResponseContentDisposition: attachment; filename="<sanitized>"`.
  - `getThumbnailUrl(slug, viewerUserId?)`: applies visibility check; requires `status === 'ready'` and `thumbnail_key` present; returns presigned GET URL for the JPEG thumbnail.
  - `reprocessVideo(userId, videoId)`: verifies ownership + `status === 'failed'`, verifies `storage_key` still exists via `storageService.headObject`, transitions `failed → processing`, clears `processing_error`, and re-enqueues `VIDEO_PROCESS_JOB`.
- Expose routes in `src/videos/videos.controller.ts` with `@Public()` on read routes (`GET /videos/:slug`, `/stream`, `/download`, `/thumbnail`) and JWT-protected `POST /videos/:id/reprocess`.
- Create comprehensive `test/videos.e2e-spec.ts` exercising the full HTTP + MinIO + Redis + Worker pipeline.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Access rules (anonymous on `ready` vs `draft`/`processing`/`failed`, owner on `draft` gets metadata but `409 VIDEO_NOT_READY` on stream/download, `reprocess` only allowed on `failed`) |
| `test/videos.e2e-spec.ts` | E2E | Full lifecycle via `supertest` + real MinIO + real Redis + real FFmpeg processing: register/login → `POST /videos/uploads/initiate` (draft + unique slug + 10GB validation) → `POST /videos/:id/uploads/parts` → real HTTP `PUT` of synthetic MP4 to MinIO → `GET /videos/:id/uploads/status` → `POST /videos/:id/uploads/complete` (`processing`) → worker processes to `ready` → anonymous `GET /videos/:slug` returns metadata & duration → anonymous `GET /videos/:slug/stream` + HTTP `Range: bytes=0-1023` against MinIO returns **`206 Partial Content`** with `Content-Range` & `Accept-Ranges: bytes` → anonymous `GET /videos/:slug/download` returns URL with `Content-Disposition: attachment` → anonymous `GET /videos/:slug/thumbnail` returns JPEG (`FF D8 FF`) → non-owner cannot access `draft` (`404`) or mutate another user's upload (`403`) → `abort` and `reprocess` flows |

**Dependencies:** SI-03.5, SI-03.6

**Acceptance criteria:**

- Anonymous user can fetch `GET /videos/:slug`, stream via `Range` (`206 Partial Content`), download (`Content-Disposition: attachment`), and fetch thumbnail for a `ready` video.
- Non-owner receives `404 VIDEO_NOT_FOUND` for `draft`, `processing`, and `failed` videos; owner can inspect `GET /videos/:slug` and trigger `POST /videos/:id/reprocess` when `failed`.

---

### SI-03.8 — OpenAPI Export, Full DoD Verification, and AI Documentation Sync (`GEMINI.md` + `CLAUDE.md`)

**Description:** Export the updated OpenAPI specification (`nestjs-project/openapi.json`), run full Definition of Done verification inside the container, confirm `video-worker` runs cleanly via Compose, and update `GEMINI.md` and `CLAUDE.md` (root and `nestjs-project/`) to accurately reflect Phase 03.

**Technical actions:**

- Run `npm run openapi:export` inside `nestjs-api` and verify `src/openapi-export.integration-spec.ts` and `test/swagger.e2e-spec.ts` pass.
- Run full DoD inside `nestjs-api`: `npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint`, `npm run build`.
- Update root `GEMINI.md`, root `CLAUDE.md`, `nestjs-project/GEMINI.md`, and `nestjs-project/CLAUDE.md` with the exact implemented Phase 03 architecture (`VideosModule`, `StorageModule`, `WorkerModule`, endpoints, Redis/BullMQ, MinIO, `video-worker`).
- Update `docs/phases/phase-03-videos/progress.md` to `Status: completed` (`8/8 completed`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/openapi-export.integration-spec.ts` | Integration | OpenAPI export succeeds with all new `videos` endpoints |
| `test/swagger.e2e-spec.ts` | E2E | Swagger UI/JSON serves updated spec cleanly |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- Full unit + integration + E2E suites pass with 0 failures.
- `npx tsc --noEmit` exits 0; `npm run lint` passes; `npm run build` produces `dist/main.js` and `dist/worker.js`.
- `GEMINI.md` and `CLAUDE.md` accurately describe only real files, services, and endpoints.

---

## Technical Specifications

### Data Model

#### Video (`videos`)

| Column | Type | Nullable | Default | Constraints / Notes |
|--------|------|----------|---------|---------------------|
| `id` | `uuid` | No | `uuid_generate_v4()` | Primary key |
| `channel_id` | `uuid` | No | — | FK → `channels(id)` `ON DELETE CASCADE`; indexed (`IDX_videos_channel_id`) |
| `slug` | `varchar(16)` | No | — | `UNIQUE` (`UQ_videos_slug`); 11-char URL-safe `[A-Za-z0-9_-]` |
| `title` | `varchar(150)` | No | — | Defaults to sanitized filename stem when omitted at initiate |
| `status` | `videos_status_enum` | No | `'draft'` | Enum: `'draft' \| 'processing' \| 'ready' \| 'failed'`; indexed (`IDX_videos_status`) |
| `original_filename` | `varchar(255)` | No | — | Original filename provided at initiate |
| `mime_type` | `varchar(100)` | No | — | Validated video MIME type (e.g., `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`) |
| `file_size_bytes` | `bigint` | No | — | Supports up to 10 GiB (`10737418240`); returned as number/string cleanly |
| `storage_key` | `varchar(500)` | No | — | `videos/{channelId}/{videoId}/source.{ext}` |
| `thumbnail_key` | `varchar(500)` | Yes | `null` | `thumbnails/{channelId}/{videoId}/thumb.jpg` |
| `upload_id` | `varchar(255)` | Yes | `null` | Active S3/MinIO multipart UploadId while in `draft` |
| `duration_seconds` | `double precision` | Yes | `null` | Populated by `ffprobe` |
| `width` | `integer` | Yes | `null` | Populated by `ffprobe` |
| `height` | `integer` | Yes | `null` | Populated by `ffprobe` |
| `metadata` | `jsonb` | Yes | `null` | `{ videoCodec, audioCodec, fps, bitrate, formatName }` |
| `processing_error` | `text` | Yes | `null` | Sanitized failure reason when `status = 'failed'` |
| `created_at` | `timestamp` | No | `now()` | `@CreateDateColumn()` |
| `updated_at` | `timestamp` | No | `now()` | `@UpdateDateColumn()` |

---

### API Contracts

#### Validation Rules

- `fileSizeBytes`: integer, min `1`, max `VIDEO_MAX_FILE_SIZE_BYTES` (default `10737418240` = 10 GiB).
- `mimeType`: allowed set `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`, `video/x-msvideo`, `video/mpeg`.
- `filename`: non-empty string, max `255` chars.
- `title`: optional string, trimmed, `1..150` chars (falls back to sanitized filename stem).
- `partNumbers`: non-empty array of unique integers `1..10000`, max `100` items per call.
- `parts` (complete): non-empty array of `{ partNumber: int (1..10000), etag: non-empty string }`.

#### POST /videos/uploads/initiate

- **Auth:** Bearer JWT required
- **Request:** `{ "title"?: "My Video", "filename": "demo.mp4", "mimeType": "video/mp4", "fileSizeBytes": 104857600 }`
- **Response (`201 Created`):**
  ```json
  {
    "videoId": "uuid",
    "slug": "aB3_k9LmN2q",
    "title": "My Video",
    "status": "draft",
    "uploadId": "s3-multipart-upload-id",
    "partSize": 10485760,
    "totalParts": 10
  }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `401 Unauthorized`, `413 VIDEO_FILE_TOO_LARGE`, `415 VIDEO_UNSUPPORTED_FORMAT`, `404 CHANNEL_NOT_FOUND`

#### POST /videos/:id/uploads/parts

- **Auth:** Bearer JWT required (channel owner)
- **Request:** `{ "partNumbers": [1, 2, 3] }`
- **Response (`200 OK`):**
  ```json
  {
    "videoId": "uuid",
    "uploadId": "s3-multipart-upload-id",
    "parts": [
      { "partNumber": 1, "url": "http://.../...", "expiresAt": "2026-12-29T18:00:00.000Z" }
    ]
  }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_UPLOAD_INVALID_STATE`

#### GET /videos/:id/uploads/status

- **Auth:** Bearer JWT required (channel owner)
- **Response (`200 OK`):**
  ```json
  {
    "videoId": "uuid",
    "status": "draft",
    "uploadId": "s3-multipart-upload-id",
    "uploadedParts": [
      { "partNumber": 1, "etag": "\"abc123\"", "size": 5242880 }
    ]
  }
  ```
- **Errors:** `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_UPLOAD_INVALID_STATE`

#### POST /videos/:id/uploads/complete

- **Auth:** Bearer JWT required (channel owner)
- **Request:** `{ "parts": [{ "partNumber": 1, "etag": "\"abc123\"" }] }`
- **Response (`202 Accepted`):**
  ```json
  {
    "videoId": "uuid",
    "slug": "aB3_k9LmN2q",
    "status": "processing"
  }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `400 VIDEO_UPLOAD_INCOMPLETE`, `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_UPLOAD_INVALID_STATE`

#### POST /videos/:id/uploads/abort

- **Auth:** Bearer JWT required (channel owner)
- **Response (`204 No Content`)**
- **Errors:** `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_UPLOAD_INVALID_STATE`

#### GET /videos/:slug

- **Auth:** `@Public()` (optional Bearer JWT for owner inspection of non-`ready` videos)
- **Response (`200 OK`):**
  ```json
  {
    "id": "uuid",
    "slug": "aB3_k9LmN2q",
    "channelId": "uuid",
    "title": "My Video",
    "status": "ready",
    "mimeType": "video/mp4",
    "fileSizeBytes": 1048576,
    "durationSeconds": 12.5,
    "width": 1920,
    "height": 1080,
    "metadata": { "videoCodec": "h264", "audioCodec": "aac", "fps": 30, "bitrate": 1500000, "formatName": "mov,mp4,m4a,3gp,3g2,mj2" },
    "processingError": null,
    "createdAt": "2026-12-29T17:00:00.000Z",
    "updatedAt": "2026-12-29T17:01:00.000Z"
  }
  ```
- **Errors:** `404 VIDEO_NOT_FOUND`

#### GET /videos/:slug/stream

- **Auth:** `@Public()` (optional Bearer JWT)
- **Response (`200 OK`):**
  ```json
  {
    "url": "http://.../streamtube-videos/videos/...?X-Amz-Signature=...",
    "expiresAt": "2026-12-29T18:00:00.000Z",
    "contentType": "video/mp4",
    "fileSizeBytes": 1048576
  }
  ```
- **Errors:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY` (owner only when not `ready`)

#### GET /videos/:slug/download

- **Auth:** `@Public()` (optional Bearer JWT)
- **Response (`200 OK`):**
  ```json
  {
    "url": "http://.../streamtube-videos/videos/...?response-content-disposition=attachment...&X-Amz-Signature=...",
    "expiresAt": "2026-12-29T18:00:00.000Z",
    "filename": "My-Video.mp4",
    "contentType": "video/mp4",
    "fileSizeBytes": 1048576
  }
  ```
- **Errors:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY` (owner only when not `ready`)

#### GET /videos/:slug/thumbnail

- **Auth:** `@Public()` (optional Bearer JWT)
- **Response (`200 OK`):**
  ```json
  {
    "url": "http://.../streamtube-videos/thumbnails/...?X-Amz-Signature=...",
    "expiresAt": "2026-12-29T18:00:00.000Z",
    "contentType": "image/jpeg"
  }
  ```
- **Errors:** `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY`

#### POST /videos/:id/reprocess

- **Auth:** Bearer JWT required (channel owner)
- **Response (`202 Accepted`):** `{ "videoId": "uuid", "slug": "aB3_k9LmN2q", "status": "processing" }`
- **Errors:** `401 Unauthorized`, `403 VIDEO_ACCESS_DENIED`, `404 VIDEO_NOT_FOUND`, `409 VIDEO_UPLOAD_INVALID_STATE`

---

### Authorization Matrix

| Endpoint | Anonymous | Authenticated (Non-Owner) | Authenticated (Channel Owner) |
|----------|-----------|---------------------------|-------------------------------|
| `POST /videos/uploads/initiate` | 401 | 201 (creates in own channel) | 201 (creates in own channel) |
| `POST /videos/:id/uploads/parts` | 401 | 403 `VIDEO_ACCESS_DENIED` | 200 (if `draft`) / 409 |
| `GET /videos/:id/uploads/status` | 401 | 403 `VIDEO_ACCESS_DENIED` | 200 (if `draft`) / 409 |
| `POST /videos/:id/uploads/complete` | 401 | 403 `VIDEO_ACCESS_DENIED` | 202 (if `draft`) / 409 |
| `POST /videos/:id/uploads/abort` | 401 | 403 `VIDEO_ACCESS_DENIED` | 204 (if `draft`) / 409 |
| `POST /videos/:id/reprocess` | 401 | 403 `VIDEO_ACCESS_DENIED` | 202 (if `failed`) / 409 |
| `GET /videos/:slug` (`status=ready`) | 200 | 200 | 200 |
| `GET /videos/:slug` (`status!=ready`) | 404 | 404 | 200 |
| `GET /videos/:slug/stream` (`ready`) | 200 | 200 | 200 |
| `GET /videos/:slug/stream` (`!=ready`) | 404 | 404 | 409 `VIDEO_NOT_READY` |
| `GET /videos/:slug/download` (`ready`) | 200 | 200 | 200 |
| `GET /videos/:slug/download` (`!=ready`) | 404 | 404 | 409 `VIDEO_NOT_READY` |
| `GET /videos/:slug/thumbnail` (`ready`) | 200 | 200 | 200 |
| `GET /videos/:slug/thumbnail` (`!=ready`) | 404 | 404 | 409 `VIDEO_NOT_READY` |

---

### Error Catalog

| Exception Class | HTTP Status | `error` Code | Default `message` |
|-----------------|-------------|--------------|-------------------|
| `VideoNotFoundException` | 404 | `VIDEO_NOT_FOUND` | `Video not found` |
| `VideoAccessDeniedException` | 403 | `VIDEO_ACCESS_DENIED` | `You do not have permission to manage this video` |
| `VideoUploadInvalidStateException` | 409 | `VIDEO_UPLOAD_INVALID_STATE` | `Video is not in a valid state for this operation` |
| `VideoFileTooLargeException` | 413 | `VIDEO_FILE_TOO_LARGE` | `Video file exceeds the maximum allowed size of 10GB` |
| `VideoUnsupportedFormatException` | 415 | `VIDEO_UNSUPPORTED_FORMAT` | `Unsupported video MIME type` |
| `VideoNotReadyException` | 409 | `VIDEO_NOT_READY` | `Video is not ready for playback or download` |
| `VideoUploadIncompleteException` | 400 | `VIDEO_UPLOAD_INCOMPLETE` | `Multipart upload could not be completed with the provided parts` |
| `ChannelNotFoundException` | 404 | `CHANNEL_NOT_FOUND` | `Channel not found for the authenticated user` |

---

### Events/Messages

#### Queue: `video-processing` (BullMQ on Redis)

- **Producer:** `VideosService.completeUpload()` and `VideosService.reprocessVideo()`
- **Consumer:** `VideoProcessingProcessor` (`src/worker/video-processing.processor.ts`) inside `video-worker` container
- **Job name:** `process-video`
- **Payload (`VideoProcessingJobData`):**
  ```typescript
  export interface VideoProcessingJobData {
    videoId: string;
    channelId: string;
    storageKey: string;
  }
  ```
- **Job options:**
  - `attempts`: `3`
  - `backoff`: `{ type: 'exponential', delay: 2000 }`
  - `removeOnComplete`: `100`
  - `removeOnFail`: `500`
- **Failure semantics:**
  - Permanent errors (missing DB row, file not found in MinIO, corrupt/non-video stream from `ffprobe`) throw `UnrecoverableError` → immediate transition to `status = 'failed'` with sanitized `processing_error`.
  - Transient errors (network/MinIO/DB timeout) trigger BullMQ exponential backoff retries; after the final attempt fails (`job.attemptsMade >= (job.opts.attempts ?? 1)`), `@OnWorkerEvent('failed')` marks `status = 'failed'` and persists `processing_error`.

---

## Dependency Map

```
SI-03.1 (Deps, Configs, Compose)
 ├── SI-03.2 (Video Entity & CreateVideos Migration)
 │    └── SI-03.4 (Exceptions, Short-ID, Channel lookup, Optional Auth, VideosModule)
 └── SI-03.3 (StorageModule — S3/MinIO Dual-Endpoint)
      └── SI-03.4
           ├── SI-03.5 (Multipart Upload Endpoints & BullMQ Enqueue)
           └── SI-03.6 (Video Worker — src/worker.ts, FFmpeg/ffprobe, Processor)
                └── SI-03.7 (Playback, Stream Range 206, Download, Thumbnail, Reprocess & E2E)
                     └── SI-03.8 (OpenAPI Export, Full DoD & GEMINI.md/CLAUDE.md Sync)
```

---

## Deliverables

- Object storage (`minio` + `minio-init`), message queue (`redis`), and standalone video worker (`video-worker`) running alongside `nestjs-api` via `nestjs-project/compose.yaml`.
- `videos` table migration linked to `channels` (`ON DELETE CASCADE`) with unique `slug` and `bigint` file size supporting up to 10 GiB.
- Multipart presigned upload workflow supporting up to 10GB without passing media bytes through NestJS, with automatic `draft` pre-registration and part-level resumability.
- Automatic background video processing extracting duration/metadata (`ffprobe`) and generating JPEG thumbnail frames (`ffmpeg`), updating status (`draft → processing → ready | failed`).
- Unique short video URLs (`slug`), streaming via presigned GET URLs (`206 Partial Content` Range requests), and file downloads (`Content-Disposition: attachment`).
- Full test suite green (unit + integration against real Postgres/MinIO/Redis/FFmpeg + E2E), `npx tsc --noEmit` exiting 0, `npm run lint` clean, and `GEMINI.md` + `CLAUDE.md` updated.
