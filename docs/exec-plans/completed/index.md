# Completed Plans

Move finished plans here (or link existing root-level plans below) instead of
deleting them. Completed plans are part of the repository memory surface and
help later agent runs understand why the code looks the way it does.

## Completed Execution Plans

- [`../web-redis-health.md`](../web-redis-health.md) (2026-11-13): Independent bounded Redis connectivity probe in the web process so Redis outages surface even when workers/scheduler are stopped.
- [`../realtime-inbox.md`](../realtime-inbox.md) (2026-11-12): Atomic SQLite revision tracking (`inbox_revision_state`, `job_revisions`), shared per-process SSE stream hub (`src/app/inbox-stream.ts`), and per-listing client reconciliation replacing 5-second HTTP polling.
- [`../operational-alerts.md`](../operational-alerts.md) (2026-11-12): SQLite-backed worker/scheduler heartbeats, durable search and scheduler failure notifications, top alert banners, header notification bell, and live failure toasts.
- [`../../plans/firecrawl-concurrency.md`](../../plans/firecrawl-concurrency.md): Per-process Firecrawl request concurrency limiter (`FIRECRAWL_CONCURRENCY`) shared across crawl and stale-check workers.
