---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-29T13:56:55-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-29T19:03:41-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-29T13:56:55-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-29T13:56:55-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-29T13:56:55-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de metadados de vídeo/canal, categorias, visibilidade `public`/`unlisted`, painel de gerenciamento, páginas de frontend Next.js, likes, comentários e inscrições (Fases 04–07).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — interface de upload e player de vídeo está fora do escopo da Fase 03.

**Sequencing notes:** Depends on Fase 01 — Configuração Base do Projeto e Fase 02 — Cadastro, Login e Gerenciamento de Conta (tabela `channels` e autenticação JWT já entregues).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (Redis + BullMQ) | @nestjs/bullmq@^11.0.4, bullmq@^5.70.0 |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Cross-layer | Large Video Upload Strategy (Up to 10GB) & Draft Pre-Registration | decided | A (S3 Multipart Upload with Presigned URLs) | @aws-sdk/client-s3@^3.1198.0, @aws-sdk/s3-request-presigner@^3.1198.0 |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Object Storage SDK, Key Layout, and Docker Dual-Endpoint Strategy | decided | A (AWS SDK v3 with Dual S3Client) | @aws-sdk/client-s3@^3.1198.0, @aws-sdk/s3-request-presigner@^3.1198.0 |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Video Worker Architecture & FFmpeg/ffprobe Processing Strategy | decided | A (Standalone `src/worker.ts` + `video-worker` container + `execFile`) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Cross-layer | Unique Video URL Identifier (`slug`) Strategy | decided | A (11-char URL-safe CSPRNG `slug` + DB `UNIQUE` + retry) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Cross-layer | Video Streaming and Download Delivery Strategy | decided | A (Presigned GET URLs Direct to Object Storage) | @aws-sdk/client-s3@^3.1198.0, @aws-sdk/s3-request-presigner@^3.1198.0 |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle, Failure Handling, and Phase 03 Access Policy | decided | A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous `ready` access) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Repo-wide | Environment Configuration Namespaces & Docker Compose Topology | decided | A (Namespaced `storage`/`queue` configs + unified `compose.yaml`) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03, phase-03-videos/TD-08 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-08 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-07 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-07, phase-03-videos/TD-08 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-03, phase-03-videos/TD-04 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-05 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-06, phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-06, phase-03-videos/TD-07 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (Redis + BullMQ) — Native NestJS 11 integration (`@nestjs/bullmq@^11.0.4`, `bullmq@^5.70.0`), built-in exponential backoff and `UnrecoverableError` semantics, lightweight Redis container in Compose, and full alignment with the existing testing guide and C4 architecture.

**Libraries:** `@nestjs/bullmq@^11.0.4`, `bullmq@^5.70.0`

### phase-03-videos/TD-02

**Recommendation:** Option A (S3 Multipart Upload with Presigned URLs) — The only option that natively supports 10GB+ uploads with zero API data-plane load and part-level resumability on both MinIO and AWS S3.

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

### phase-03-videos/TD-03

**Recommendation:** Option A (AWS SDK v3 with Dual S3Client and `WHEN_REQUIRED` checksums) — Standard S3 interface with zero MinIO lock-in, full multipart presigning support, and clean internal/external SigV4 handling in Docker.

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

### phase-03-videos/TD-04

**Recommendation:** Option A (Standalone `src/worker.ts` in dedicated `video-worker` container + direct `execFile` for `ffprobe`/`ffmpeg`) — Reuses all NestJS/TypeORM/Storage infrastructure cleanly, runs as a separate worker container, avoids deprecated libraries, and processes 10GB files without memory blowups.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Option A (11-char URL-safe CSPRNG `slug` via `node:crypto` + DB `UNIQUE` + retry) — Short YouTube-style URLs, zero ESM/Jest friction, and database-enforced uniqueness matching the project's existing retry convention in `ChannelsService`.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Option A (Presigned GET URLs Direct to Object Storage) — Aligns directly with the project's C4 diagram, eliminates media bandwidth load on the NestJS API, delivers native HTTP `206 Partial Content` range streaming via MinIO/S3, and produces clean OpenAPI-typed JSON contracts.

**Libraries:** `@aws-sdk/client-s3@^3.1198.0`, `@aws-sdk/s3-request-presigner@^3.1198.0`

### phase-03-videos/TD-07

**Recommendation:** Option A (4-state lifecycle + BullMQ retry/`UnrecoverableError` + anonymous `ready` access) — Protects drafts/processing/failed videos cleanly, supports owner inspection and reprocessing, and aligns with anonymous playback from day one.

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Option A (Namespaced `storage`/`queue` configs + unified `compose.yaml`) — Single-command full-stack boot, consistent with Phase 01–02 configuration patterns and Docker Networking rules.

**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01
- `@nestjs/config` with `ConfigModule.forRoot({ isGlobal: true })` and `registerAs()` namespaced factories.

### phase-01-configuracao-base/TD-02
- `joi` validation schema in `src/config/env.validation.ts` for fail-fast startup validation.

### phase-01-configuracao-base/TD-03
- Modular config files under `src/config/*.config.ts`, consumed via `@Inject(config.KEY)` and `ConfigType<typeof config>`.

### phase-02-auth/TD-02
- Global `JwtAuthGuard` (`APP_GUARD`) with `@Public()` opt-out and `@CurrentUser()` (`JwtPayload: { sub, email }`).

### phase-02-auth/TD-06
- `class-validator` + `class-transformer` with global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.

### phase-02-auth/TD-07
- `DomainException` subclasses in `src/common/exceptions/domain.exception.ts` mapped by `DomainExceptionFilter` to `{ statusCode, error, message }`.

### openapi-docs-nestjs/TD-01
- `@nestjs/swagger` with `@ApiTags`, `@ApiBearerAuth('access-token')`, `@ApiOperation`, `@ApiResponse`, `ApiErrorEnvelope`, and `npm run openapi:export` generating `nestjs-project/openapi.json`.

## Inherited Conventions

- **Language:** Prose in Portuguese/English matching prior phases; all code identifiers, endpoints, error codes, and SQL names in English.
- **Database Naming:** `snake_case` columns (`channel_id`, `created_at`, `updated_at`), UUID primary keys (`@PrimaryGeneratedColumn('uuid')`), `synchronize: false` with versioned TypeORM migrations under `src/database/migrations/`.
- **Error Handling:** Services throw `DomainException` subclasses — never NestJS HTTP exceptions directly. Controllers are thin delegations with Swagger annotations.
- **Layer Separation & Single Responsibility:** `StorageModule` owns S3/MinIO operations; `ChannelsModule` owns channel lookup; `VideosModule` owns video lifecycle, upload orchestration, and queue publishing; `WorkerModule` owns BullMQ consumption and FFmpeg/ffprobe execution.
- **Testing:** `*.spec.ts` (unit, no I/O), `*.integration-spec.ts` (real DB/MinIO/Redis/FFmpeg, run with `--runInBand`), `*.e2e-spec.ts` (full HTTP cycle via `supertest` reproducing `main.ts` global pipes/filters).
- **Docker Networking:** Always use Compose service names (`db`, `minio`, `redis`, `mailpit`), never `localhost` inside containers.
