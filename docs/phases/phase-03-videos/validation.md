---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-29T14:36:36-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-29T14:36:36-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-29T14:35:52-03:00"
issues:
  - id: DG-1
    status: resolved
    summary: "ChannelsService lacked findByUserId helper needed by VideosModule for channel ownership"
    resolved_by: "Included in SI-03.4 (extend ChannelsService with findByUserId and export ChannelsService)"
  - id: DG-2
    status: resolved
    summary: "JwtAuthGuard skipped optional JWT parsing on @Public() routes needed for owner draft reads"
    resolved_by: "phase-03-videos/TD-07 (optional Bearer token parsing on @Public routes in SI-03.4)"
  - id: MD-1
    status: resolved
    summary: "AWS SDK v3.729+ flexible checksums break MinIO presigned UploadPart requests unless WHEN_REQUIRED"
    resolved_by: "phase-03-videos/TD-03 + library-refs.md (Context7 verified)"
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ (Frontend out of scope for Phase 03.)

## Resolved Issues

- **DG-1** — `ChannelsService` from Phase 02 only exposed `createChannel(userId, email)`. Resolved by adding `findByUserId(userId: string): Promise<Channel | null>` inside `ChannelsService` (preserving Single Responsibility) in `SI-03.4`.
- **DG-2** — `JwtAuthGuard` returned `true` immediately on `@Public()` handlers without parsing an optional `Authorization: Bearer` header. Resolved per `phase-03-videos/TD-07` by optionally populating `request.user` on `@Public()` routes when a valid Bearer token is present (silently ignoring absent/invalid tokens so anonymous playback stays unrestricted) in `SI-03.4`.
- **MD-1** — `@aws-sdk/client-s3@^3.1198.0` defaults `requestChecksumCalculation` to `WHEN_SUPPORTED`, injecting CRC32 headers into presigned `UploadPart` URLs incompatible with standard HTTP clients/MinIO. Resolved via Context7 lookup in `phase-03-videos/TD-03` and recorded in `library-refs.md` (`WHEN_REQUIRED`).
