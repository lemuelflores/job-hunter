# Technical debt and tracked follow-ups

Track deferred work here rather than expanding active execution plans. Deferred
items are not commitments to implement them without evidence or user approval.

## Summary Index

| ID | Date | Area | Debt | Severity / Likelihood | Trigger to Revisit |
| --- | --- | --- | --- | --- | --- |
| `TD-001` | 2026-11-13 | `workflow/` & `infra/bullmq.ts` | Missing SQLite-to-BullMQ queue handoffs on post-commit crash or Redis outage | Medium-High / Low-Medium | Observed listings stuck in `pending` with no active/waiting BullMQ job, or repeated manual `repair` usage |
| `TD-002` | 2026-11-13 | `integrations/llm/` & `infra/bullmq.ts` | Sustained LLM HTTP 429 or 401/403 windows can exhaust retries across the waiting `assessment` queue | High / Medium-High | Assessment backlog transitions en masse to `failed` during an LLM quota window or expired OAuth session |
| `TD-003` | 2026-11-13 | `integrations/firecrawl.ts` & `workflow/crawl.ts` | Anti-bot HTTP 403/401 Firecrawl responses mark crawl `terminal` (`unavailable`) with no UI/CLI retry path | Medium / Medium | Live non-ATS listings marked `terminal` by Cloudflare/anti-bot 403/401, or need to retry a `terminal` crawl |
| `TD-004` | 2026-11-13 | `integrations/firecrawl.ts` & `workflow/stale-check.ts` | In-process `FIRECRAWL_CONCURRENCY` FIFO queue does not prioritize active crawls ahead of background stale checks | Low-Medium / Medium | Noticeable crawl latency for newly discovered non-ATS listings during a daily stale-check sweep |
| `TD-005` | 2026-11-13 | `integrations/search/google.ts` | Autom Google search pagination only retries HTTP 500 and rate-limit 401, not 429/502/503/504 | Low / Medium | `search_failed` notifications from Autom caused by transient HTTP 429, 502, 503, or 504 responses |
| `TD-006` | 2026-11-13 | `workflow/assess-job.ts` & `integrations/llm/` | Duplicate LLM token spend on worker crash, 120s timeout, or concurrent stall redelivery before `saveAssessment` | Low / Low-Medium | Repeated duplicate LLM charges or frequent 120s timeouts on slow reasoning models |

## TD-001 — Detect or automatically repair missing listing queue handoffs

- **Status:** deferred; no reported current problem.
- **Recorded:** 2026-11-12 (updated 2026-11-13).
- **Severity / Likelihood:** Medium-High / Low-Medium.
- **Trigger to revisit:** observed listings left waiting because eligible pending
  work has no queued/running delivery, repeated manual `repair` usage, or other
  evidence that the current recovery path is inadequate.
- **Scenario:** SQLite commits `state = 'pending'` before `enqueue()` is called in
  `saveDiscoveries` (`src/workflow/discover.ts`), `addManualListing`
  (`src/workflow/add-manual-listing.ts`), `backfillAssessments`
  (`src/workflow/backfill-assessments.ts`), `reassess` and `retry`
  (`src/infra/bullmq.ts`), and `crawlJob` (`src/workflow/crawl.ts`). If the
  process crashes or Redis is unavailable after the SQLite commit and before
  `enqueue()` succeeds (or after `crawl` attempts exhaust while `assessment` is
  still `'pending'`), domain data survives in SQLite with `state = 'pending'` and
  no BullMQ job in Redis. Because the UI Retry action requires `state === 'failed'`
  (`ReviewQueues.retry` in `src/infra/bullmq.ts`), the listing has no UI retry
  path and remains waiting unless rediscovered in search or recovered via CLI
  `repair`. This is separate from a missed browser live-update event.
- **Current mitigation:** explicit `repair` restores eligible unfinished delivery
  without resetting exhausted stages or overwriting completed checkpoints; crawl
  stall redelivery on non-final attempts also calls `enqueueMissingStages` when
  `!store.needsStage(id, 'crawl')`.
- **Potential follow-up:** run `queues.repair(store)` on worker startup and/or
  periodically compare eligible SQLite work with queue state to report or repair
  missing delivery automatically. Do not automatically rerun paid discovery
  searches as part of listing repair.
- **Investigation required:** concurrent handoffs, stable BullMQ task IDs and
  deduplication lifecycle, queue-state races, stage generations, checkpoint reuse,
  and Redis recovery. A grace period may avoid false positives but cannot prove
  safety by itself; meaningful pending-age checks may need additional timestamps.
- **Acceptance boundary if implemented:** preserve retry limits, avoid duplicate
  active work, recover safely if the original producer resumes, and surface failed
  recovery without claiming all pending listings are broken.
- **Scope decision:** deliberately excluded from operational alerts and real-time
  inbox delivery. Revisit only if it becomes a practical problem.

## TD-002 — Prevent sustained LLM rate limits or auth failures from exhausting the assessment queue

- **Status:** deferred; identified during pipeline failure analysis.
- **Recorded:** 2026-11-13.
- **Severity / Likelihood:** High / Medium-High.
- **Trigger to revisit:** assessment backlog transitions en masse to `'failed'`
  during an LLM quota window (HTTP 429) or after OAuth credentials expire (HTTP
  401/403).
- **Scenario:** LLM providers (`src/integrations/llm/{chatgpt,gemini,groq}/request.ts`)
  throw `RateLimitError` on HTTP 429. Authentication and policy errors vary by
  provider; ChatGPT also reports documented plan-usage limit errors in streams.
  Unlike `stale-check` (which persists provider cooldowns in
  `stale_provider_backoff`), the `assessment` worker has no provider-level
  cooldown, `Retry-After` parsing, or pause-on-auth-error, and retries
  `AuthenticationError` 3 times per listing. If a rate-limit window or auth outage
  lasts longer than the ~3-minute BullMQ retry window (3 attempts, 60s exponential
  backoff), the worker continues pulling waiting jobs (`concurrency: 1`) and marks
  every queued assessment `'failed'`.
- **Current mitigation:** `assessment` queue runs at `concurrency: 1` with 3
  attempts and 60s exponential backoff; failed assessments retain checkpoints and
  can be retried after credentials or quota recover.
- **Potential follow-up:** fail fast or pause/alert on `AuthenticationError`
  without burning attempts across the backlog, and honor `Retry-After` or apply a
  provider-level cooldown on `RateLimitError` so quota windows delay assessment
  delivery rather than exhausting all queued jobs.
- **Investigation required:** BullMQ worker pause/rate-limit primitives vs.
  SQLite-backed cooldown state, interaction with `removeOnFail: false` and
  `jobId: 'listing-${id}'`, and whether auth/rate-limit outages should emit an
  `operational_notifications` entry.
- **Acceptance boundary if implemented:** preserve bounded retries for per-listing
  transient errors while preventing a provider-wide 401/403/429 window from
  exhausting waiting jobs in the `assessment` queue.

## TD-003 — Handle anti-bot HTTP 403/401 crawl responses and `terminal` stage retryability

- **Status:** deferred; identified during pipeline failure analysis.
- **Recorded:** 2026-11-13.
- **Severity / Likelihood:** Medium / Medium.
- **Trigger to revisit:** live job listings scraped via Firecrawl are permanently
  marked `terminal` (`eligibility = 'error'`) due to transient anti-bot or
  Cloudflare 403/401 responses, or user needs to retry a `terminal` crawl stage.
- **Scenario:** `PageError` (`src/integrations/extraction.ts`) classifies only
  HTTP `[408, 425, 429]` and `>= 500` as `retryable`. When Firecrawl returns
  `metadata.statusCode = 403` (or `401`) on a live listing (`src/integrations/firecrawl.ts`),
  `crawlJob` (`src/workflow/crawl.ts`) treats the non-retryable `PageError` as a
  permanent failure and calls `store.terminalCrawl()`, setting `crawl` to
  `'terminal'` and `assessment` to `'blocked'`. Because `ReviewQueues.retry` and
  `store.resetStage` only accept `state === 'failed'`, there is no UI or CLI retry
  path for `'terminal'` stages.
- **Current mitigation:** registered ATS extractors use public JSON APIs and only
  throw `PageError(404 | 410)` for missing listings; structured HTML JSON-LD runs
  before Firecrawl and falls back to Firecrawl on error.
- **Potential follow-up:** either narrow automatic `terminalCrawl` to definitive
  missing-listing statuses (`404`, `410`, matching `checkAvailability` in
  `src/workflow/stale-check.ts`) so other 4xx statuses fail after retries into
  `'failed'`, or allow explicit user retry (`ReviewQueues.retry` / `resetStage`)
  to reset a `'terminal'` crawl stage and unblock `'assessment'`.
- **Investigation required:** how often non-404/410 4xx responses from Firecrawl
  represent dead listings vs. bot challenges, and what state transitions are needed
  to cleanly unblock downstream stages (`assessment`, `jobs.eligibility`,
  `jobs.stack_status`) if `'terminal'` is made retryable.
- **Acceptance boundary if implemented:** dead listings (404/410) still avoid
  wasting retries and LLM calls, while transient anti-bot blocks or explicitly
  retried listings can recover without manual SQLite edits.

## TD-004 — Prioritize active crawls over stale checks in the Firecrawl concurrency limiter

- **Status:** deferred; identified during pipeline failure analysis.
- **Recorded:** 2026-11-13.
- **Severity / Likelihood:** Low-Medium / Medium.
- **Trigger to revisit:** noticeable delay in new non-ATS listings completing
  `crawl` while a daily `stale-check` sweep is running.
- **Scenario:** `acquireRequest` in `src/integrations/firecrawl.ts` enforces an
  in-process FIFO semaphore (`FIRECRAWL_CONCURRENCY`, default `1`) shared by both
  `crawl` and `stale-check`. During a discovery burst that coincides with a daily
  stale sweep (`stale-check` ticks every 5s), stale-check requests interleave with
  active crawl requests for the single Firecrawl slot.
- **Current mitigation:** registered ATS listings bypass Firecrawl entirely, and
  `claimStaleCheck` paces stale checks to at most one every 5 seconds.
- **Potential follow-up:** prioritize `crawl` waiters ahead of `stale-check`
  waiters in `acquireRequest`, or skip/defer `firecrawl`-backed stale-check claims
  when `crawl` has pending work.
- **Investigation required:** whether priority queueing in `firecrawl.ts` is
  sufficient or if `claimStaleCheck` in `sqlite.ts` should inspect pending
  `crawl` stages.
- **Acceptance boundary if implemented:** new listing crawls are not delayed by
  background stale checks, and stale sweeps still make progress once crawl bursts
  drain without starving indefinitely.

## TD-005 — Broaden transient HTTP retry statuses for Google search pagination

- **Status:** deferred; identified during pipeline failure analysis.
- **Recorded:** 2026-11-13.
- **Severity / Likelihood:** Low / Medium.
- **Trigger to revisit:** `search_failed` operational notifications from Autom.dev
  caused by transient HTTP `429`, `502`, `503`, or `504` responses.
- **Scenario:** `searchPage` in `src/integrations/search/google.ts` retries up to
  2 times only when `response.status === 500` or when `response.status === 401`
  with `"rate limit"` in the error message. Standard HTTP `429`, `502`, `503`, or
  `504` responses throw immediately, aborting pagination for that query and
  raising `DiscoveryPartialFailure` (with `DiscoveryQueue` configured for
  `attempts: 1`).
- **Current mitigation:** earlier pages already fetched in the same run are
  preserved, saved to SQLite, and enqueued for `crawl` before
  `DiscoveryPartialFailure` is thrown, and the next scheduled cron tick retries
  discovery.
- **Potential follow-up:** include HTTP `429`, `502`, `503`, and `504` in the
  per-page retry condition in `src/integrations/search/google.ts`.
- **Investigation required:** verify Autom.dev status code and rate-limit header
  behavior for gateway and throttling errors.
- **Acceptance boundary if implemented:** transient 429/5xx page errors retry up
  to the bounded per-page limit (2 retries) without retrying permanent 4xx
  configuration or auth errors.

## TD-006 — Duplicate LLM token spend on worker crash, SQLite lock timeout, or 120s request timeout

- **Status:** deferred; accepted design trade-off.
- **Recorded:** 2026-11-13.
- **Severity / Likelihood:** Low / Low-Medium.
- **Trigger to revisit:** repeated duplicate LLM charges or frequent 120s
  timeouts (`AbortSignal.timeout(120_000)`) on valid slow reasoning responses.
- **Scenario:** if the worker crashes after an LLM request starts but before
  `store.saveAssessment()` commits, if SQLite fails during `saveAssessment()`, or
  if a high-effort reasoning model takes >120s and times out, BullMQ retries the
  `assessment` job (up to 3 attempts), issuing a new LLM request. Additionally, if
  a stalled worker and a replacement worker run `assessJob` concurrently,
  `assessJob` (`src/workflow/assess-job.ts`) does not re-check
  `store.needsStage(id, 'assessment')` after `await review(...)` before calling
  `store.saveAssessment()`, so the second finisher throws `'Stage is not pending'`
  from `completeStage` (preserving the first saved assessment, but triggering a
  no-op retry).
- **Current mitigation:** `saveAssessment` commits atomically in SQLite, and
  `assessJob` exits immediately at startup when `!store.needsStage(id, 'assessment')`.
- **Potential follow-up:** re-check `if (!store.needsStage(id, 'assessment')) return;`
  after `await review(...)` in `assessJob` (matching `crawlJob`), and tune the
  120s LLM timeout if slow reasoning models time out in practice.
- **Investigation required:** none unless timeouts or concurrent stall redeliveries
  are observed in worker diagnostics.
- **Acceptance boundary if implemented:** never overwrite a completed assessment
  checkpoint or fail a task that another worker already completed.
