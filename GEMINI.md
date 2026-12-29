# GEMINI.md

> Instruções de workspace para o **Antigravity** (portado da fundação original em `CLAUDE.md` / `.claude/`).
> Regras granulares vivem em `.agents/rules/*.md`, skills do workflow em `.agents/skills/*/SKILL.md`, contratos de leitura de subagents em `.agents/agents/*.md` e configuração de referência MCP em `.agents/mcp_config.json`.

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express) & Video Worker. Contains modules: `auth/`, `users/`, `channels/`, `mail/`, `storage/`, `videos/`, `worker/`, `swagger/`, `common/`, `config/`, `database/`.
- `docs/` — Project documentation, architecture diagrams, technical decisions (`docs/decisions/`), and phase/task planning (`docs/phases/`, `docs/tasks/`).
- `next-frontend/` — Frontend Next.js (Phases 01–02 implemented).
- `.agents/` — Antigravity workspace customization root (`rules/`, `skills/`, `agents/`, `mcp_config.json`).

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams from Object Storage
- **API** (Nest.js) → business rules, auth, reads/writes DB, orchestrates uploads to storage, publishes jobs to queue, sends emails
- **Video Worker** (`video-worker` container, `src/worker.ts` + `src/worker/`, FFmpeg/ffprobe) → consumes jobs from BullMQ queue `video-processing`, probes metadata, generates JPEG thumbnails, updates DB and storage
- **Database** (`db`, PostgreSQL 17) → `users`, `channels`, `refresh_tokens`, `verification_tokens`, `videos`
- **Object Storage** (`minio`, S3-compatible MinIO + AWS SDK v3) → video files (`videos/{channelId}/{videoId}/source.{ext}`) and thumbnails (`thumbnails/{channelId}/{videoId}/thumb.jpg`)
- **Message Queue** (`redis`, Redis 7 + BullMQ) → video processing job queue (`video-processing`)
- **Email Service** (`mailpit`, SMTP) → account confirmation and password recovery

## Phase 03 — Videos Module, Storage, Queue & Worker

- **Storage (`src/storage/`):** `StorageModule` / `StorageService` wraps `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` with dual `S3Client` instances (`STORAGE_ENDPOINT` for internal container traffic and `STORAGE_PUBLIC_ENDPOINT` for client presigned URLs) and `requestChecksumCalculation: 'WHEN_REQUIRED'`.
- **Upload & Playback (`src/videos/`):** `VideosModule` (`VideosController`, `VideosService`, `Video` entity, `VideoStatus` enum) implements S3 Multipart presigned uploads up to 10 GiB with automatic `draft` pre-registration, 11-character URL-safe unique `slug`, resumable part listing, presigned streaming URLs (HTTP Range `206 Partial Content`), presigned attachment downloads, thumbnails, and reprocessing.
  - Upload endpoints (JWT required): `POST /videos/uploads/initiate`, `POST /videos/:id/uploads/parts`, `GET /videos/:id/uploads/status`, `POST /videos/:id/uploads/complete`, `POST /videos/:id/uploads/abort`, `POST /videos/:id/reprocess`.
  - Playback endpoints (`@Public()` for `ready`; owner-only JWT for `draft`/`processing`/`failed`): `GET /videos/:slug`, `GET /videos/:slug/stream`, `GET /videos/:slug/download`, `GET /videos/:slug/thumbnail`.
- **Status Lifecycle:** `draft` → `processing` → `ready` | `failed` (with `processing_error` persisted on permanent failure or exhausted retries).
- **Video Worker (`src/worker.ts`, `src/worker/`):** Standalone NestJS application context (`WorkerModule`, `VideoProcessingProcessor`, `FfmpegService`) running in the dedicated `video-worker` container. Consumes `process-video` jobs from Redis/BullMQ (`attempts: 3`, exponential backoff, `UnrecoverableError` for corrupt media), reads videos via internal presigned GET URLs (no full-file RAM buffering), extracts duration/resolution/codecs via `ffprobe`, and uploads JPEG thumbnails generated via `ffmpeg`.

## Docker Networking

This project runs entirely in containers. When configuring connections between services (database, cache, queue, storage, etc.), **always use the Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the container network using their service names (e.g., `db`, `mailpit`, `minio`, `redis`, `nestjs-api`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.

## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage & Subagent Mapping (Antigravity)

When working on any task (planning, implementing, debugging, refactoring, reviewing, etc.), decompose the request into its underlying subtasks and concerns, then activate the matching skills in `.agents/skills/*/SKILL.md`:

- Planning pipeline: `research` → `plan-context` → `plan-validate` ↔ `plan-resolve` → `plan-build` → `implement`
- Backend conventions & testing: `nestjs-best-practices`, `typeorm`, `testing-guide-nestjs-project`
- Heavy read-only scans originally defined in `.agents/agents/*.md` (`decisions-reader`, `decisions-detail-reader`, `phases-reader`, `plan-reader`, etc.) are executed in Antigravity via `invoke_subagent` (`research` subagent) following the same structured return contracts.

## Library Documentation Lookup

Before implementing any feature, you MUST use **Context7** (`ctx7` CLI or Context7 MCP plugin) to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using Context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as variable declarations, basic control flow, or simple CRUD using established project patterns. If a library is involved and there is uncertainty, documentation lookup is mandatory.
