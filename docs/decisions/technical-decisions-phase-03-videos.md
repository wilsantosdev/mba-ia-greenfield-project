---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-29
scope_description: "Backend architecture for Phase 03 (Upload & Video Processing): S3/MinIO object storage, Redis/BullMQ queue, 10GB multipart presigned uploads, standalone FFmpeg worker, unique short URLs, presigned streaming (Range 206) & download, status lifecycle, and Docker Compose infrastructure."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend API and standalone video worker; receives `StorageModule`, `VideosModule`, `WorkerModule` (`src/worker.ts`), `Video` entity + migration, `storage`/`queue` configs, and Docker Compose services (`minio`, `minio-init`, `redis`, `video-worker`).
- `next-frontend/` — Frontend out of scope for Phase 03 (UI for video upload/playback belongs to later phases; no open decision in this document).

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/diagrams/software-arch.mermaid` explicitly marks the Message Queue container as `TBD`. Video processing (ffprobe metadata extraction + FFmpeg thumbnail generation) is CPU/IO-intensive and must run asynchronously outside the HTTP request cycle, with automatic retries on transient failures, backoff, concurrency control, and observable job state.

**Options:**

### Option A: Redis + BullMQ (`@nestjs/bullmq` + `bullmq`)
Uses Redis as the backing broker with BullMQ managing named queues, delayed retries with exponential backoff, `UnrecoverableError` for permanent failures, job states (`waiting`/`active`/`completed`/`failed`), and worker concurrency. Integrates natively with NestJS 11 via `@nestjs/bullmq@^11.0.4` (`BullModule.forRootAsync`, `BullModule.registerQueue`, `@Processor`, `WorkerHost`).

- **Pros:** First-class NestJS 11 integration (already anticipated in `testing-guide-nestjs-project`). Lightweight single container (`redis:7-alpine`) in Docker Compose. Built-in exponential backoff, `UnrecoverableError`, job inspection, and graceful shutdown. Redis also prepares the stack for future distributed rate limiting or caching.
- **Cons:** In-memory primary storage (requires AOF/RDB persistence if strict durability across broker restarts is needed). Less flexible than AMQP for complex pub/sub topic routing across polyglot microservices.

### Option B: RabbitMQ (`amqplib` / `@nestjs/microservices`)
Dedicated AMQP 0-9-1 broker with exchanges, queues, manual ack/nack, and Dead-Letter Exchanges (DLX) for retry/failure pipelines.

- **Pros:** Industry-standard message broker with durable queues on disk, rich routing topologies, and built-in management UI. Strong choice when multiple heterogeneous services consume events.
- **Cons:** Significantly higher boilerplate in NestJS to implement exponential backoff retries (requires TTL + DLX queue chains) and job state tracking. Heavier container footprint (Erlang VM) without corresponding benefit for a single-consumer video-processing pipeline.

### Option C: PostgreSQL-backed Queue (`pg-boss`)
Stores jobs in PostgreSQL tables using `SKIP LOCKED` polling.

- **Pros:** Zero new infrastructure containers; transactional enqueueing alongside DB writes.
- **Cons:** Does not fulfill the dedicated `Message Queue` container in `docs/diagrams/software-arch.mermaid` or the Compose infrastructure requirement. Adds polling load to the primary relational database.

**Recommendation:** **Option A (Redis + BullMQ)** — Native NestJS 11 integration (`@nestjs/bullmq@^11.0.4`, `bullmq@^5.70.0`), built-in exponential backoff and `UnrecoverableError` semantics, lightweight Redis container in Compose, and full alignment with the existing testing guide and C4 architecture.

**Decision:** **A (Redis + BullMQ)**

**Libraries:** `@nestjs/bullmq@^11.0.4`, `bullmq@^5.70.0`

**Revisions:**
- 2026-12-29 — Pinned `@nestjs/bullmq@^11.0.4` and `bullmq@^5.70.0` (replacing `^12.1.0` / `^6.9.7`). Rationale: `@nestjs/bullmq@12.x` ships ESM-only `dist/index.js` which conflicts with the project's CommonJS `ts-jest` configuration; the `^11.x` line is the official NestJS 11 CommonJS release.

---

## TD-02: Large Video Upload Strategy (Up to 10GB) & Draft Pre-Registration

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** Users must upload videos up to 10GB (`10 * 1024 * 1024 * 1024` = 10,737,418,240 bytes) without blocking the NestJS API or exhausting memory, with resumability on connection drops (`docs/project-plan.md` §4), and automatic pre-registration of the video record in `draft` status when the upload starts.

**Options:**

### Option A: S3 Multipart Upload with Presigned URLs (Direct Client → Object Storage)
The API orchestrates the upload lifecycle without ever receiving video bytes:
1. `POST /videos/uploads/initiate` validates metadata (`title`, `filename`, `mimeType`, `fileSize` ≤ 10GB), creates the `Video` record with `status = 'draft'` and unique `slug`, initiates `CreateMultipartUpload` on S3/MinIO, computes `partSize` (minimum 5MB, scaling up to keep `totalParts <= 10000`), and returns `videoId`, `slug`, `uploadId`, `partSize`, `totalParts`, and initial presigned part URLs (or on-demand signing).
2. `POST /videos/:id/uploads/parts` issues fresh presigned `UploadPartCommand` URLs for requested part numbers (supports renewing expired URLs and resuming interrupted uploads).
3. `GET /videos/:id/uploads/status` queries `ListPartsCommand` on S3/MinIO so the client knows which parts already succeeded after a disconnect.
4. `POST /videos/:id/uploads/complete` executes `CompleteMultipartUploadCommand`, transitions `draft → processing`, and enqueues the BullMQ processing job.
5. `POST /videos/:id/uploads/abort` executes `AbortMultipartUploadCommand` and cleans up the draft upload.

- **Pros:** Zero video payload passes through NestJS (API memory/CPU stay flat regardless of 10GB uploads). Native S3/MinIO support for objects up to 5TB (10,000 parts × up to 5GB each). Built-in resumability via `ListPartsCommand` + per-part presigned URLs. Works identically on MinIO (local) and AWS S3 (production).
- **Cons:** Multi-step client handshake (initiate → upload parts → complete) instead of a single HTTP request. Requires CORS configuration on S3/MinIO in production for direct browser `PUT` calls.

### Option B: tus Resumable Upload Protocol (`@tus/server` + `@tus/s3-store`)
Implements the open tus protocol over HTTP PATCH offsets, forwarding chunks to S3.

- **Pros:** Standardized resumable protocol with mature client SDKs (`tus-js-client`).
- **Cons:** Every byte of the 10GB upload still flows through the tus server/API process, requiring a separate `tusd` container or heavy API bandwidth/proxy handling.

### Option C: Single Presigned `PUT` URL
API generates a single presigned `PutObjectCommand` URL for the whole file.

- **Pros:** Simplest client flow (only 2 API calls).
- **Cons:** S3/MinIO hard limit for a single `PUT` object is **5GB** — fails the 10GB requirement and offers zero resumability on network failure.

**Recommendation:** **Option A (S3 Multipart Upload with Presigned URLs)** — The only option that natively supports 10GB+ uploads with zero API data-plane load and part-level resumability on both MinIO and AWS S3.

**Decision:** **A (S3 Multipart Upload with Presigned URLs)**

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

---

## TD-03: Object Storage SDK, Key Layout, and Docker Dual-Endpoint Strategy

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Object storage is already decided as S3-compatible (MinIO locally in Docker, AWS S3 in production). Two cross-component details must be fixed: the Node.js S3 SDK configuration (including AWS SDK v3 flexible checksum compatibility with MinIO) and how presigned URLs work across Docker internal networking (`minio:9000`) versus external client access (`localhost:9000`), since AWS SigV4 includes the `Host` header in the signature.

**Options:**

### Option A: Official AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) with Dual S3Client (`STORAGE_ENDPOINT` + `STORAGE_PUBLIC_ENDPOINT`)
Maintains two `S3Client` instances inside `StorageService`:
- **Internal client** pointing to `STORAGE_ENDPOINT` (e.g., `http://minio:9000`) for all server-to-server operations (`CreateMultipartUpload`, `ListParts`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `PutObject`, `HeadObject`, `DeleteObject`, and internal presigned URLs for the worker).
- **Public signer client** pointing to `STORAGE_PUBLIC_ENDPOINT` (defaults to `STORAGE_ENDPOINT` when unset) exclusively for `getSignedUrl` responses returned to external clients.
Both clients configure `forcePathStyle: true` (via `STORAGE_FORCE_PATH_STYLE`) and `requestChecksumCalculation: 'WHEN_REQUIRED'` + `responseChecksumValidation: 'WHEN_REQUIRED'` to avoid automatic `x-amz-checksum-crc32` headers that break browser/MinIO presigned `UploadPart` requests (AWS SDK JS v3 issue #6810).
Key layout:
- Video source: `videos/{channelId}/{videoId}/source.{ext}`
- Thumbnail: `thumbnails/{channelId}/{videoId}/thumb.jpg`

- **Pros:** Official AWS SDK with full TypeScript types and zero vendor lock-in (seamless MinIO → AWS S3 switch via env vars). Solves SigV4 host mismatch cleanly between Docker internal tests and host browsers. Prevents the known AWS SDK v3.729+ checksum signature bug on MinIO.
- **Cons:** Two client instances to manage in `StorageService` (mitigated by sharing credentials/region config).

### Option B: `minio` JavaScript SDK
Uses the MinIO-specific Node.js client library.

- **Pros:** Slightly shorter API for MinIO-only setups.
- **Cons:** Couples backend code to MinIO client conventions rather than standard AWS SDK v3; weaker multipart upload presigning primitives compared to `@aws-sdk/s3-request-presigner`.

**Recommendation:** **Option A (AWS SDK v3 with Dual S3Client and `WHEN_REQUIRED` checksums)** — Standard S3 interface with zero MinIO lock-in, full multipart presigning support, and clean internal/external SigV4 handling in Docker.

**Decision:** **A (AWS SDK v3 with Dual S3Client)**

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

---

## TD-04: Video Worker Architecture & FFmpeg/ffprobe Processing Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** `docs/diagrams/software-arch.mermaid` specifies a separate `Video Worker (FFmpeg)` container that consumes jobs from the queue, reads/saves files on Object Storage, and updates PostgreSQL. It must handle videos up to 10GB without downloading the entire file into RAM.

**Options:**

### Option A: Standalone NestJS Entrypoint (`src/worker.ts`) in Dedicated `video-worker` Docker Container + Direct `ffprobe`/`ffmpeg` via `child_process.execFile`
Runs inside `nestjs-project/` using `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server), packaged in a dedicated `video-worker` Compose service built from `Dockerfile.worker` (Node + `ffmpeg` apt package, which ships both `ffmpeg` and `ffprobe`).
To handle up to 10GB files safely:
1. Worker generates a short-lived **internal** presigned GET URL (`STORAGE_ENDPOINT=http://minio:9000`).
2. `FfmpegService` invokes `ffprobe -v error -print_format json -show_format -show_streams <presignedUrl>` via `execFile` (no shell injection; `ffprobe` reads only container headers via HTTP Range requests, never buffering 10GB).
3. `FfmpegService` invokes `ffmpeg -y -ss <timestamp> -i <presignedUrl> -frames:v 1 -vf scale=640:-2 -f image2pipe -vcodec mjpeg pipe:1` (capturing a single JPEG frame at `min(duration * 0.1, 5)` seconds, with fallback to `0` for ultra-short videos) and uploads the resulting buffer directly to `thumbnails/{channelId}/{videoId}/thumb.jpg` via `PutObjectCommand`.
4. Updates the `Video` row in PostgreSQL with `duration_seconds`, `width`, `height`, `metadata` (JSONB), `thumbnail_key`, and `status = 'ready'`.

- **Pros:** Zero duplication of TypeORM entities, migrations, or config schemas between API and Worker. Runs as a genuine isolated `video-worker` container in Compose. No deprecated npm wrappers (such as unmaintained `fluent-ffmpeg`). HTTP Range input to `ffprobe`/`ffmpeg` keeps memory constant even for 10GB files.
- **Cons:** Requires `ffmpeg` installed in `Dockerfile.worker` (and `Dockerfile.dev` if running worker integration tests inside `nestjs-api`).

### Option B: Separate Node.js Project Directory (`video-worker/`)
Independent `package.json`, `tsconfig.json`, and DB client outside `nestjs-project/`.

- **Pros:** Physically isolated dependency graph.
- **Cons:** Duplicates PostgreSQL entity definitions, config validation, and S3 client code; introduces schema drift risk and extra build/test setup with no architectural upside in this monorepo.

### Option C: `fluent-ffmpeg` Wrapper Library
Uses the `fluent-ffmpeg` npm package to build CLI arguments.

- **Pros:** Fluent JS builder API.
- **Cons:** `fluent-ffmpeg` was officially archived/deprecated in 2025; wrapping `execFile('ffprobe' | 'ffmpeg', args)` directly is simpler, safer against shell injection, easier to unit-test, and zero extra dependencies.

**Recommendation:** **Option A (Standalone `src/worker.ts` in dedicated `video-worker` container + direct `execFile` for `ffprobe`/`ffmpeg`)** — Reuses all NestJS/TypeORM/Storage infrastructure cleanly, runs as a separate worker container, avoids deprecated libraries, and processes 10GB files without memory blowups.

**Decision:** **A (Standalone `src/worker.ts` + dedicated `video-worker` container + direct `execFile` FFmpeg/ffprobe)**

**Libraries:** — (Node.js built-in `node:child_process` + system `ffmpeg`/`ffprobe` binary in Docker image)

---

## TD-05: Unique Video URL Identifier (`slug`) Strategy

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video requires a short, URL-safe, globally unique identifier (`docs/project-plan.md` §4: *"cada vídeo precisa de uma URL curta e única que nunca conflite com outro vídeo"*). Using sequential auto-increment IDs leaks volume and enables trivial enumeration; full UUIDs (36 chars) produce verbose URLs.

**Options:**

### Option A: 11-Character URL-Safe Random Short ID (`[A-Za-z0-9_-]`) via Node `crypto.randomBytes` + DB `UNIQUE` Constraint + Collision Retry
Generates an 11-character YouTube-style slug using Node's native `crypto.randomBytes` mapped uniformly to the 64-char URL-safe alphabet (`64^11 ≈ 7.37 × 10^19` possibilities). Enforced by a PostgreSQL `UNIQUE` constraint on `videos.slug`, with automatic retry loop (up to 5 attempts using savepoints/unique violation detection, matching `ChannelsService` conventions).

- **Pros:** Zero external dependencies (avoids ESM-only `nanoid` v5 compatibility friction with Jest/CommonJS ts-jest). Short, YouTube-idiomatic URLs (`/videos/:slug`). Collision probability is astronomically low and strictly guarded by the database `UNIQUE` index + retry.
- **Cons:** Requires a small ~15-line utility function (`short-id.util.ts`) instead of an npm import.

### Option B: `nanoid` npm package
Uses `nanoid(11)` from the `nanoid` package.

- **Pros:** Well-known library.
- **Cons:** `nanoid` v5 is ESM-only, which creates extra Jest/ts-jest transform friction in a CommonJS/nodenext NestJS codebase for a 15-line CSPRNG helper.

### Option C: UUIDv4 in URL
Exposes `video.id` (36 chars) directly in public URLs.

- **Pros:** No extra column.
- **Cons:** Violates `docs/project-plan.md` §4's requirement for a *short* unique URL and couples public URLs to internal primary keys.

**Recommendation:** **Option A (11-char URL-safe CSPRNG `slug` via `node:crypto` + DB `UNIQUE` + retry)** — Short YouTube-style URLs, zero ESM/Jest friction, and database-enforced uniqueness matching the project's existing retry convention in `ChannelsService`.

**Decision:** **A (11-char URL-safe CSPRNG `slug` via `node:crypto` + DB `UNIQUE` + retry)**

**Libraries:** — (Node.js built-in `node:crypto`)

---

## TD-06: Video Streaming and Download Delivery Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Users must stream videos without downloading the entire file first (HTTP Range seeking / `206 Partial Content`) and also download the video file on demand. `docs/diagrams/software-arch.mermaid` explicitly models `Frontend --Streams (HTTPS)--> Object Storage`.

**Options:**

### Option A: Presigned GET URLs Direct to Object Storage (MinIO/S3)
The API validates video existence, status, and authorization, then returns short-lived Presigned GET URLs pointing directly to MinIO/S3:
- `GET /videos/:slug/stream` → returns `{ url, expiresAt, contentType, fileSizeBytes }` (presigned `GetObjectCommand` URL). Clients/players issue HTTP `Range: bytes=start-end` requests directly against MinIO/S3, which natively responds with `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, and `Content-Length`.
- `GET /videos/:slug/download` → returns `{ url, expiresAt, filename, contentType, fileSizeBytes }` (presigned `GetObjectCommand` URL with `ResponseContentDisposition: attachment; filename="<sanitized-title>.<ext>"`).
- `GET /videos/:slug/thumbnail` → returns `{ url, expiresAt, contentType }` (presigned `GetObjectCommand` URL for `thumbnail_key`).

- **Pros:** Matches `docs/diagrams/software-arch.mermaid` (`Frontend → Object Storage`). Zero video egress bandwidth through NestJS API — scales seamlessly to S3/CloudFront in production. Native RFC 9110 `Range` / `206 Partial Content` support provided by MinIO/S3 without re-implementing range parsing or holding open Node streams. Clean JSON contract documented in OpenAPI (`openapi.json`).
- **Cons:** Requires dual-endpoint configuration (`STORAGE_ENDPOINT` vs `STORAGE_PUBLIC_ENDPOINT`) so presigned URLs work both inside Docker tests and from host browsers. URLs expire after TTL (configurable, default 3600s).

### Option B: API Proxy Streaming (`Range` → S3 `GetObjectCommand` → `res.pipe`)
NestJS intercepts `Range` headers, requests the byte slice from MinIO, and pipes the stream back with `206 Partial Content`.

- **Pros:** Real-time per-request access revocation and no dual-endpoint configuration needed.
- **Cons:** Routes all video egress traffic and long-lived connections through the NestJS API layer, creating a scalability bottleneck and diverging from the C4 diagram (`Frontend → Object Storage`).

### Option C: HLS Transcoding (`.m3u8` + `.ts` segments)
Worker transcodes uploaded videos into adaptive bitrate HLS playlists and segments.

- **Pros:** Adaptive bitrate streaming for variable network conditions.
- **Cons:** Re-encoding up to 10GB videos is extremely slow and compute-intensive, explodes storage usage, and is beyond the Phase 03 scope (which specifies metadata extraction, thumbnail generation, and streaming playback without full download).

**Recommendation:** **Option A (Presigned GET URLs Direct to Object Storage)** — Aligns directly with the project's C4 diagram, eliminates media bandwidth load on the NestJS API, delivers native HTTP `206 Partial Content` range streaming via MinIO/S3, and produces clean OpenAPI-typed JSON contracts.

**Decision:** **A (Presigned GET URLs Direct to Object Storage)**

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

---

## TD-07: Video Status Lifecycle, Failure Handling, and Phase 03 Access Policy

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** A video transitions across asynchronous stages (`draft` → `processing` → `ready` or `failed`). We need explicit rules for allowed state transitions, failure persistence/recovery, and who can read/stream videos in Phase 03 before Phase 04 introduces `public`/`unlisted` visibility flags.

**Options:**

### Option A: Four-State Enum (`draft | processing | ready | failed`) + BullMQ Retries (`3` attempts, exponential backoff) + `UnrecoverableError` + Public Access for `ready` Only
- **States:** `draft` (created on initiate) → `processing` (set on upload complete + job enqueued) → `ready` (worker finished metadata + thumbnail) | `failed` (permanent failure or retries exhausted, with sanitized `processing_error` persisted).
- **Recovery:** Channel owner can call `POST /videos/:id/reprocess` when `status === 'failed'` to transition `failed → processing` and re-enqueue the job (verifying object still exists in storage).
- **Access in Phase 03:**
  - Read endpoints (`GET /videos/:slug`, `/stream`, `/download`, `/thumbnail`) are decorated with `@Public()` and inspect an optional `Authorization: Bearer <token>` header when present.
  - When `video.status === 'ready'`, anonymous and authenticated users can access metadata, stream, download, and thumbnail.
  - When `video.status !== 'ready'` (`draft`, `processing`, `failed`), only the authenticated channel owner (`video.channel_id === userChannel.id`) may inspect `GET /videos/:slug`; non-owners and anonymous callers receive `404 VIDEO_NOT_FOUND` (preventing draft enumeration). Calling `/stream`, `/download`, or `/thumbnail` on a non-`ready` video returns `409 VIDEO_NOT_READY` for the owner and `404 VIDEO_NOT_FOUND` for non-owners.
  - All upload mutation endpoints (`initiate`, `parts`, `status`, `complete`, `abort`, `reprocess`) require valid JWT auth and channel ownership.

- **Pros:** Matches `docs/project-plan.md` anonymous viewing model while protecting in-progress/failed uploads from public exposure. Cleanly extensible in Phase 04 by adding a `visibility` column without breaking existing status semantics. Distinguishes transient infra errors (retried) from corrupt/non-video files (`UnrecoverableError` → immediate `failed`).
- **Cons:** Requires an optional-auth helper/guard on public video read endpoints so owners can inspect their own `draft`/`processing`/`failed` videos.

### Option B: All Video Endpoints Protected by JWT in Phase 03
Restricts all video reads/streams to authenticated users until Phase 05.

- **Pros:** Slightly simpler guard setup.
- **Cons:** Contradicts the platform's core anonymous playback model described in `CLAUDE.md`/`GEMINI.md` and `docs/project-plan.md`.

**Recommendation:** **Option A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous access for `ready` videos only)** — Protects drafts/processing/failed videos cleanly, supports owner inspection and reprocessing, and aligns with anonymous playback from day one.

**Decision:** **A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous access for `ready` videos only)**

**Libraries:** — (uses `@nestjs/jwt`, `bullmq` decided in prior/current TDs)

---

## TD-08: Environment Configuration Namespaces & Docker Compose Topology

**Scope:** Repo-wide

**Capability:** Transversal — covers: "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Phase 03 introduces MinIO, Redis, and the standalone `video-worker` container alongside `nestjs-api`, `db`, and `mailpit`. All services must follow the project's Docker Networking rule (Compose service names as hosts, never `localhost`), namespaced `registerAs` configs (Phase 01 TD-03), and Joi fail-fast validation (Phase 01 TD-02).

**Options:**

### Option A: Namespaced `storage.config.ts` + `queue.config.ts` + Unified `nestjs-project/compose.yaml` with `minio`, `minio-init`, `redis`, and `video-worker`
- Adds `src/config/storage.config.ts` (`STORAGE_ENDPOINT`, `STORAGE_PUBLIC_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_FORCE_PATH_STYLE`, `STORAGE_PRESIGNED_UPLOAD_EXPIRATION_SECONDS`, `STORAGE_PRESIGNED_READ_EXPIRATION_SECONDS`).
- Adds `src/config/queue.config.ts` (`REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `VIDEO_QUEUE_CONCURRENCY`, `VIDEO_MAX_FILE_SIZE_BYTES`).
- Extends `env.validation.ts` (Joi) and `.env.example` with Compose-ready defaults (`STORAGE_ENDPOINT=http://minio:9000`, `REDIS_HOST=redis`).
- Extends `nestjs-project/compose.yaml` with:
  - `minio` (`minio/minio`, ports `9000` API + `9001` Console, healthcheck)
  - `minio-init` (`minio/mc`, one-shot bucket initialization `mb --ignore-existing`)
  - `redis` (`redis:7-alpine`, port `6379`, healthcheck `redis-cli ping`)
  - `video-worker` (built from `Dockerfile.worker` with `ffmpeg`, running `npm run worker:dev` / `node dist/worker.js`, `depends_on` `db`, `redis`, `minio`)
- Also installs `ffmpeg` in `Dockerfile.dev` so integration/E2E tests executed inside `nestjs-api` can invoke real `ffprobe`/`ffmpeg` binaries directly.

- **Pros:** Single `docker compose up -d` brings up the entire backend stack cleanly. Follows every Phase 01–02 convention (`registerAs`, Joi, Compose DNS). Real `ffmpeg` available both in `video-worker` and in `nestjs-api` test runs.
- **Cons:** Slightly larger `Dockerfile.dev` image due to `ffmpeg` (~80–120MB).

### Option B: Separate `compose.worker.yaml` File
Splits storage/queue/worker into a secondary Compose file.

- **Pros:** Allows starting API without worker.
- **Cons:** Violates the requirement that storage, queue, and worker come up together with the backend via `docker compose up -d` and complicates test environment setup.

**Recommendation:** **Option A (Namespaced `storage`/`queue` configs + unified `nestjs-project/compose.yaml`)** — Single-command full-stack boot, consistent with Phase 01–02 configuration patterns and Docker Networking rules.

**Decision:** **A (Namespaced `storage`/`queue` configs + unified `nestjs-project/compose.yaml`)**

**Libraries:** — (extends existing `@nestjs/config` + `joi`)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|----------------|--------|
| TD-01 | Backend | Message Queue Technology | Option A (Redis + BullMQ) | **A (Redis + BullMQ)** |
| TD-02 | Cross-layer | Large Video Upload Strategy (Up to 10GB) & Draft Pre-Registration | Option A (S3 Multipart Upload with Presigned URLs) | **A (S3 Multipart Upload with Presigned URLs)** |
| TD-03 | Backend | Object Storage SDK, Key Layout, and Docker Dual-Endpoint Strategy | Option A (AWS SDK v3 with Dual S3Client) | **A (AWS SDK v3 with Dual S3Client)** |
| TD-04 | Backend | Video Worker Architecture & FFmpeg/ffprobe Processing Strategy | Option A (Standalone `src/worker.ts` + `video-worker` container + `execFile`) | **A (Standalone `src/worker.ts` + `video-worker` container + `execFile`)** |
| TD-05 | Cross-layer | Unique Video URL Identifier (`slug`) Strategy | Option A (11-char URL-safe CSPRNG `slug` + DB `UNIQUE` + retry) | **A (11-char URL-safe CSPRNG `slug` + DB `UNIQUE` + retry)** |
| TD-06 | Cross-layer | Video Streaming and Download Delivery Strategy | Option A (Presigned GET URLs Direct to Object Storage) | **A (Presigned GET URLs Direct to Object Storage)** |
| TD-07 | Backend | Video Status Lifecycle, Failure Handling, and Phase 03 Access Policy | Option A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous `ready` access) | **A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous `ready` access)** |
| TD-08 | Repo-wide | Environment Configuration Namespaces & Docker Compose Topology | Option A (Namespaced `storage`/`queue` configs + unified `compose.yaml`) | **A (Namespaced `storage`/`queue` configs + unified `compose.yaml`)** |
