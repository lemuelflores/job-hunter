# RELIABILITY.md

This file defines how Job Hunter proves it is healthy, observable, and
restartable.

## Standard Paths

- **Bootstrap:**
  ```sh
  pnpm install
  cp .env.example .env
  ```
- **Default verification (fast, no Redis/browser/paid calls required):**
  ```sh
  pnpm typecheck && pnpm check && pnpm test
  ```
- **Queue & worker verification (isolated Redis required):**
  ```sh
  docker compose --profile test up -d redis-test
  pnpm test:queue
  ```
- **Browser & production build verification:**
  ```sh
  pnpm test:browser
  ```
- **Start full local stack:**
  ```sh
  docker compose up -d
  ```
- **Start web dev server on host (port 3001):**
  ```sh
  pnpm dev
  ```
- **Debug or inspect runtime:**
  ```sh
  pnpm job-hunter jobs
  pnpm job-hunter repair
  pnpm job-hunter resume
  pnpm job-hunter check-url "<listing-url>"
  docker compose ps
  docker compose logs -f web workers scheduler
  ```

## Required Runtime Signals

- **Process heartbeats (`operational_heartbeats` in SQLite):**
  - `workers` and `scheduler` write heartbeats every 10 seconds (`src/entrypoints/heartbeat.ts`).
  - Heartbeats expire after 30 seconds (`STALE_MS`), with a 30-second `unknown` grace period on fresh startup when no heartbeat has ever been recorded.
  - `ready` reflects whether all enabled BullMQ consumers (`workers`) or cron tasks (`scheduler`) are running and unpaused.
  - `redis_ready` reflects whether the process's Redis clients report a healthy connection.
- **Direct web Redis health check (`src/infra/redis-health.ts`):**
  - The Next.js web process probes `REDIS_URL` directly with a bounded timeout so Redis outages are surfaced even when `workers` and `scheduler` are stopped and their heartbeats are stale.
- **Durable operational notifications (`operational_notifications` in SQLite):**
  - Records `search_failed` (Google/Autom or Freehire discovery failures, flagging `partial: true` when earlier pages were saved) and `scheduler_enqueue_failed`.
  - Delivered to the browser via initial snapshot and SSE (`type: 'notifications'`), producing a live toast for newly arriving failures and persisting in the header bell dropdown until explicitly cleared.
- **Live stream liveness (`/api/inbox/stream` in `src/app/inbox-stream.ts`):**
  - Shared per-process SQLite revision observer polls `inbox_revision_state` every 250ms (with immediate in-process wakeups for web mutations and 50ms coalescing).
  - Emits an SSE heartbeat comment every 15 seconds only after verifying SQLite readability.
  - Clients reconnect with 500ms–5s exponential backoff and display a persistent warning banner whenever live freshness cannot be established.
- **Structured worker diagnostics (`src/infra/worker-diagnostics.ts`):**
  - Logs structured JSON failure and stall diagnostics for discovery, crawl, assessment, and stale-check jobs without leaking secrets or candidate documents.
  - Assessment gate transitions include the provider, state, trigger, and
    classification. A paused gate is visible in the inbox health banner.

## Golden Journeys

1. **Discovery to live inbox assessment:**
   - **Flow:** Enqueue discovery (`pnpm job-hunter fetch freehire` or `pnpm job-hunter fetch google --ats ashby`) -> worker saves new URLs to SQLite -> `crawl` extracts full listing text -> `assessment` evaluates against `cv.md` and `candidate-profile.md` -> listing transitions from `waiting` to `complete` in the open browser inbox via SSE within ~1s.
   - **Verification:** `test/unified-pipeline.test.mjs`, `test/workers.queue.mjs`, `test/web-next.browser.mjs`.
2. **Manual URL submission:**
   - **Flow:** User submits a job URL via the inbox "Add listing" dialog (`POST /api/inbox` with `action: 'add'`) or `pnpm job-hunter add <url>` -> URL is normalized and deduplicated -> new listing appears immediately in the inbox and queues `crawl` -> `assessment`.
   - **Verification:** `test/manual-url.test.mjs`, `test/inbox-api.test.mjs`, `test/v2/review.spec.ts`.
3. **Inbox triage, filtering, and explicit stage retry:**
   - **Flow:** User filters listings by status, recommendation (`Apply`/`Maybe`/`Skip`), minimum score, or search query; changes a listing's status (`applied`, `hidden`, `rejected`, `active`); or clicks Retry on a `failed` listing stage (`POST /api/inbox/retry` or `pnpm job-hunter retry --stage <stage> --id <id>`).
   - **Verification:** `test/inbox-api.test.mjs`, `test/v2/review.spec.ts`, `test/web-next.browser.mjs`.
4. **Service degradation, operational alerts, and recovery:**
   - **Flow:** Workers, scheduler, Redis, or SSE connection becomes unavailable -> inbox keeps already-loaded listings usable while displaying an accurate alert banner -> service recovers -> alert clears automatically and client catches up from SQLite revision cursor without duplicate backlog toasts.
   - **Verification:** `test/operational-health.test.mjs`, `test/inbox-stream.test.mjs`, `test/web-next.browser.mjs`.

## Reliability Rules

- **ChatGPT migration:** Stop assessment workers before the first sign-in after
  upgrading, run `pnpm job-hunter auth`, and select an account-available model
  in `.env` before restarting workers. Legacy Codex credentials cannot be
  reused. Failed assessments are retried only through the existing explicit
  retry commands. Review limits at <https://chatgpt.com/settings/usage>.
- **OAuth refresh:** Refreshes are serialized within a process, not between
  processes. Avoid running sign-in concurrently with assessment workers. In the
  unlikely event simultaneous refreshes invalidate a session, sign in again.
- **Assessment recovery:** Fix the provider limit, credentials, or candidate
  documents, then use the inbox **Resume** button or `pnpm job-hunter resume`.
  Recovery tests one eligible listing; choosing Resume before a displayed
  provider reset time intentionally tests early. Existing failed stages still
  require explicit retry.
- **No feature is complete if the system cannot restart cleanly afterward:** Workers and scheduler must drain active jobs on `SIGINT`/`SIGTERM` and stop heartbeats cleanly.
- **Checkpoints must be idempotent across crashes and redeliveries:** Saving extracted text or an assessment and marking its stage `complete` must happen in one SQLite transaction. If a worker crashes after committing to SQLite but before enqueueing the next stage, `pnpm job-hunter repair` restores missing queue tasks without resetting exhausted stages.
- **Reporting must never break business work:** Heartbeat or notification persistence errors must be caught and logged without turning a successful discovery or scheduled tick into a failure.
- **Cleanup is part of reliability:** SSE streams, Redis health probes, and test servers must release timers, sockets, and file locks deterministically on disconnect or abort.
