# GEMINI.md (`nestjs-project/`)

> Instruções do subprojeto backend para o **Antigravity** (portado de `nestjs-project/CLAUDE.md`).

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, storage, queue, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside containers. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000` (with `ffmpeg`/`ffprobe` installed for integration/E2E tests)
- `video-worker` — Standalone NestJS worker (`src/worker.ts` / `dist/worker.js`) consuming BullMQ `video-processing` jobs with `ffmpeg`/`ffprobe`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — Mailpit SMTP (`1025`) & Web UI (`8025`)
- `redis` — Redis 7 (`redis:7-alpine`), port `6379` (BullMQ queue backend)
- `minio` — MinIO S3-compatible object storage (`coollabsio/minio:latest`), API port `9000`, Web Console `9001`
- `minio-init` — One-shot bucket initializer creating `streamtube-videos`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/ (main.js and worker.js)
npm run start:prod                       # Run compiled API build
npm run worker:dev                       # Run video worker in watch mode
npm run worker:prod                      # Run compiled video worker (dist/worker.js)

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the root `GEMINI.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test live in `.agents/rules/nestjs-testing.md`.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (`AuthModule`, `UsersModule`, `ChannelsModule`, `MailModule`, `StorageModule`, `VideosModule`) registered in `AppModule`, plus `WorkerModule` (`src/worker.ts`) for background video processing
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

### Videos, Storage & Worker (`src/videos/`, `src/storage/`, `src/worker/`)

- **Storage (`src/storage/`):** `StorageService` configures dual `S3Client` instances (`STORAGE_ENDPOINT` internal + `STORAGE_PUBLIC_ENDPOINT` client signer) with `forcePathStyle: true` and `requestChecksumCalculation: 'WHEN_REQUIRED'`.
- **Videos (`src/videos/`):** `Video` entity (`videos` table via `1780000000000-CreateVideos.ts`) linked to `channels` (`ON DELETE CASCADE`), `bigint` `file_size_bytes` (up to 10 GiB), unique 11-char `slug`, and `VideoStatus` (`draft` | `processing` | `ready` | `failed`).
  - Upload orchestration (JWT): `POST /videos/uploads/initiate`, `POST /videos/:id/uploads/parts`, `GET /videos/:id/uploads/status`, `POST /videos/:id/uploads/complete`, `POST /videos/:id/uploads/abort`, `POST /videos/:id/reprocess`.
  - Playback & download (`@Public()` for `ready`; owner JWT for non-`ready`): `GET /videos/:slug`, `GET /videos/:slug/stream` (presigned GET URL supporting HTTP `Range` / `206 Partial Content`), `GET /videos/:slug/download` (`Content-Disposition: attachment`), `GET /videos/:slug/thumbnail`.
- **Worker (`src/worker/`, `src/worker.ts`):** `VideoProcessingProcessor` consumes BullMQ queue `video-processing` (`process-video` jobs), reads uploaded videos via internal presigned URLs with `FfmpegService` (`ffprobe` + `ffmpeg`), uploads `thumbnails/{channelId}/{videoId}/thumb.jpg`, and updates `videos` to `ready` or `failed`.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules in `.agents/rules/nestjs-controllers.md`.
