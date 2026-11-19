# Completed Plans

Move finished plans here (or link existing root-level plans below) instead of
deleting them. Completed plans are part of the repository memory surface and
help later agent runs understand why the code looks the way it does.

## Completed Execution Plans

- [`2026-11-19-autom-payment-alert.md`](2026-11-19-autom-payment-alert.md) (2026-11-19): Persistent, fenced Autom payment-required alert and recovery.
- [`2026-11-18-arc-extraction.md`](2026-11-18-arc-extraction.md) (2026-11-18): Arc public job-post extraction and identity validation.
- [`2026-11-14-llm-rate-limit-and-auth-gate.md`](2026-11-14-llm-rate-limit-and-auth-gate.md) (2026-11-16): Provider-aware assessment cooldown, pause, and fenced manual recovery (`TD-002`).
- [`2026-11-13-google-discovery-queue-concurrency.md`](2026-11-13-google-discovery-queue-concurrency.md) (2026-11-13): Consolidated the 13 per-ATS Google discovery queues into a single shared `google` BullMQ queue (`concurrency: 5`, `setGlobalConcurrency(5)`) with per-ATS job payloads (`{ ats }`) and deduplication (`{ id: ats }`) so scheduled fan-out respects Autom.dev's 5 req/sec rate limit while keeping queued ATS jobs in `waiting` state.
- [`2026-11-13-inbox-report-and-triage-ux.md`](2026-11-13-inbox-report-and-triage-ux.md) (2026-11-13): Two-zone asymmetric evaluation report brief (`.report__brief-grid` and `.report__vitals`, omitting empty alert/point sections), consolidated header summary pill below the role title, persistent right-pane selection across review-status transitions with one-click status switching, `explicit_gap` danger badge mapping, and distinct empty-bucket vs. zero-match filter copy.
- [`../web-redis-health.md`](../web-redis-health.md) (2026-11-13): Independent bounded Redis connectivity probe in the web process so Redis outages surface even when workers/scheduler are stopped.
- [`../realtime-inbox.md`](../realtime-inbox.md) (2026-11-12): Atomic SQLite revision tracking (`inbox_revision_state`, `job_revisions`), shared per-process SSE stream hub (`src/app/inbox-stream.ts`), and per-listing client reconciliation replacing 5-second HTTP polling.
- [`../operational-alerts.md`](../operational-alerts.md) (2026-11-12): SQLite-backed worker/scheduler heartbeats, durable search and scheduler failure notifications, top alert banners, header notification bell, and live failure toasts.
- [`../../plans/firecrawl-concurrency.md`](../../plans/firecrawl-concurrency.md): Per-process Firecrawl request concurrency limiter (`FIRECRAWL_CONCURRENCY`) shared across crawl and stale-check workers.
