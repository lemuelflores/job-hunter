# Shared Google Discovery Queue and Concurrency Limit

## Objective

Eliminate recurring `search_failed` notifications caused by Autom.dev's 5 requests/sec subscription rate limit by consolidating the 13 per-ATS Google discovery queues into a single shared `google` BullMQ queue (`concurrency: 5`, `setGlobalConcurrency(5)`) where each ATS is enqueued as an independent, deduplicated job (`{ ats }`, `deduplication: { id: ats }`).

## Status and ownership

- Status: completed (2026-11-13).
- Current step: None — all slices implemented, verified, and documented.
- Owner: implementing agent.

## Context and root cause

1. When commit `a4c5aa7` split Google discovery into one BullMQ queue and worker per ATS (`concurrency: 1` per queue), only 3 ATS providers were registered (`ashby`, `greenhouse`, `lever`), producing at most 3 concurrent Autom.dev requests.
2. Ten additional ATS providers were later added (`GOOGLE_ATS` now has 13 entries). At the top of every hour (`0 * * * *`), the scheduler enqueues all 13 queues simultaneously, and all 13 workers fire `GET https://api.autom.dev/v1/google/search` within ~12ms.
3. Because Autom.dev enforces a 5 requests/sec limit (returning HTTP 401 `"Rate limit exceeded: You've exceeded the 5 request/sec rate limit on your subscription"`), 8–10 of the 13 initial requests fail and retry in lockstep after fixed 2000ms delays (`src/integrations/search/google.ts`), colliding with subsequent retries and page-2 requests until 1–3 ATS workers exhaust all 3 attempts and record `search_failed` notifications in `operational_notifications`.
4. Meanwhile, `runParallelGoogleSearchesDetailed` in `src/integrations/search/google.ts` still defaults to `concurrency: 5`, which became a no-op once each worker passed a 1-element query array (`[scopedGoogleQuery(config.query, ats.hosts)]`).
5. Because Autom.dev is the shared upstream bottleneck across all 13 Google ATS searches—and each ATS search fetches its pages sequentially (1 in-flight request at a time, taking 2.3s–5.4s per page)—the queue itself should model that shared bottleneck rather than marking all 13 jobs `active` behind an in-memory semaphore.

## Scope and agreed behavior

### Slice 1: Shared `google` Queue with Per-ATS Jobs and Concurrency 5 (`src/infra/bullmq.ts`)

1. **Two discovery queues corresponding to the two upstream discovery sources (`google` and `freehire`):**
   - `DiscoveryQueue` takes `source: DiscoverySource` (`'google' | 'freehire'`).
   - Queue name in Redis is `'google'` for Google discovery and `'freehire'` for Freehire discovery.
2. **Per-ATS job payloads and deduplication on the `google` queue:**
   - Enqueueing a Google ATS search adds a job to the `'google'` queue with job name `ats`, payload `{ ats }`, and `{ deduplication: { id: ats } }`.
   - Enqueueing Freehire adds a job to the `'freehire'` queue with payload `{}` and `{ deduplication: { id: 'freehire' } }`.
   - While an ATS job is `waiting` or `active` in the `'google'` queue, duplicate enqueues for that same ATS remain deduplicated without blocking other ATS selectors.
3. **Queue concurrency reflects the upstream bottleneck:**
   - The `'google'` worker configures `concurrency: 5` and `await this.queue.setGlobalConcurrency(5)` so at most 5 ATS searches are `active` in BullMQ at once, while the remaining queued ATS searches stay in `waiting` state in Redis.
   - The `'freehire'` worker retains `concurrency: 1` and `await this.queue.setGlobalConcurrency(1)`.
4. **Preserve per-ATS worker diagnostics and layer isolation:**
   - Validate non-empty `task.data.ats` in `src/infra/bullmq.ts` while keeping `GoogleAts` as a type-only import (`createGoogleSearch` validates against `ATS_DEFINITIONS` in `src/entrypoints/compose.ts`) so `src/infra/bullmq.ts` never imports `src/entrypoints/` or `src/infra/config.ts` at runtime.
   - Emit `delivery_started` and `delivery_finished` events with the existing fields (`source: 'google'`, `worker: ats`, `ats`, `delivery_id`, `attempt`, `attempt_limit`, `outcome`, etc.).

### Slice 2: Entrypoint Wiring (`src/entrypoints/workers.ts`, `src/entrypoints/scheduler.ts`, `src/entrypoints/cli.ts`, `src/entrypoints/compose.ts`)

1. **Single Google worker consumer (`src/entrypoints/workers.ts`, `src/entrypoints/cli.ts`, `src/entrypoints/compose.ts`):**
   - `startGoogleWorker(store, queues, queue, profile)` starts a single BullMQ `Worker` on the `'google'` `DiscoveryQueue` (`concurrency: 5`) that receives `ats` for each dequeued job and runs `reportDiscovery(store, 'google', ats, createGoogleSearch(profile.google, ats), ...)`.
   - `pnpm job-hunter workers` starts one `google` worker (when `profile.google.enabled` is `true`) instead of 13 separate worker instances.
2. **CLI `fetch google` (`src/entrypoints/cli.ts`):**
   - `pnpm job-hunter fetch google` enqueues all `GOOGLE_ATS` targets onto the shared `google` queue via `Promise.allSettled`, preserving per-ATS `{"source":"google","ats":"...","queued":"..."}` stdout lines and partial admission failure reporting (`AggregateError`).
   - `pnpm job-hunter fetch google --ats <ats>` enqueues only the selected ATS onto the shared `google` queue.
3. **Scheduler fan-out (`src/entrypoints/scheduler.ts`, `src/entrypoints/cli.ts`):**
   - On each `GOOGLE_CRON` tick, enqueue each ATS in `GOOGLE_ATS` onto the `google` queue independently so a failed enqueue for one ATS still attempts sibling ATS targets and reports `onEnqueueFailure('google', ats)` (`scheduler_enqueue_failed` with `target: ats`).

### Slice 3: Tests and System-of-Record Documentation (`test/workers.queue.mjs`, `ARCHITECTURE.md`, `README.md`, `docs/product-specs/discovery-and-extraction.md`)

1. **Queue and worker tests (`test/workers.queue.mjs`):**
   - Add an explicit concurrency test verifying that when all `GOOGLE_ATS` jobs are enqueued onto the `google` queue, at most 5 run concurrently (`active === 5`) while the remaining jobs stay `waiting` in Redis until active jobs complete, and that a held ATS search does not block the other 4 concurrent slots from completing all remaining ATS searches.
   - Update existing `DiscoveryQueue` and `startGoogleWorker` fixtures/assertions in `test/workers.queue.mjs` to use the shared `google` queue with per-ATS job payloads and `getGlobalConcurrency() === 5`.
2. **Documentation updates (`ARCHITECTURE.md`, `README.md`, `docs/product-specs/discovery-and-extraction.md`):**
   - Update `ARCHITECTURE.md` ("Concurrency is per queue: the Google discovery queue admits five active ATS searches, the crawl queue admits two active tasks, and other queues admit one each").
   - Update `docs/product-specs/discovery-and-extraction.md` to reflect that `scheduler` and `fetch google` enqueue per-ATS tasks onto the shared `google` discovery queue bounded at concurrency 5.

## Out of scope

- Queueing individual pagination pages as separate BullMQ jobs (pages within a single ATS search remain sequential inside that ATS's job to preserve cross-page URL deduplication, the 100-result per-ATS cap, per-ATS job deduplication, and `partial: true` failure reporting).
- Adding an in-memory semaphore to `src/integrations/search/google.ts`.
- Changing `crawl`, `assessment`, `stale-check`, or `freehire` queue behavior.
- Broadening Autom.dev non-rate-limit HTTP retry status codes (`TD-005` in `docs/exec-plans/tech-debt-tracker.md`).

## Verification path

1. **Static and default suite:** `pnpm typecheck && pnpm check && pnpm test`.
2. **Isolated Redis queue suite:** `pnpm test:queue` (`test/workers.queue.mjs` and `test/stale-worker.queue.mjs`).

## Risks and blockers

- **Drain/transition of legacy per-ATS Redis queues on restart:** Existing running containers use per-ATS queue names (`ashby`, `greenhouse`, ..., `gem`). Because discovery tasks are stateless triggers recreated on the next cron tick (`0 * * * *`) or `fetch google` run, switching `workers` and `scheduler` to the `google` queue does not risk losing domain data in SQLite; however, recreating the `scheduler` and `workers` containers (`docker compose up -d --build scheduler workers`) is required for the running stack to pick up the change.
- **Scheduler overlap protection per ATS:** If `startDiscoveryScheduler` uses a single cron task for `google` that fans out across `GOOGLE_ATS`, `noOverlap: true` on that cron task naturally prevents overlapping ticks while an enqueue batch is in progress, while per-ATS `Promise.allSettled` preserves independent sibling admission and per-ATS `scheduler_enqueue_failed` notifications.

## Open decisions

None.

## Progress log

- 2026-11-13: Investigated `operational_notifications` in `jobs.sqlite` and `workers` container logs. Confirmed all 11 `search_failed` notifications were caused by Autom.dev's 5 req/sec rate limit when all 13 per-ATS workers fired simultaneously at the top of each hour.
- 2026-11-13: Reviewed commit history (`a4c5aa7`, `49c3089`) and system design with the user. Agreed to reflect the shared Autom.dev bottleneck in BullMQ via a single `google` queue (`concurrency: 5`) with 1 job per ATS (including its sequential pagination) rather than an in-memory semaphore across 13 workers or per-page queue jobs. Created this execution plan.
- 2026-11-13: Implemented Slice 1 (`src/infra/bullmq.ts`), Slice 2 (`src/entrypoints/workers.ts`, `src/entrypoints/scheduler.ts`, `src/entrypoints/cli.ts`, `src/entrypoints/compose.ts`), and Slice 3 (`test/workers.queue.mjs`, `ARCHITECTURE.md`, `docs/product-specs/discovery-and-extraction.md`). Verified that stubbing `GOOGLE_DISCOVERY_CONCURRENCY` to 13 failed the new concurrency test as expected, then verified `pnpm typecheck`, `pnpm check`, `pnpm test` (511 pass), and `pnpm test:queue` (35 pass) with `GOOGLE_DISCOVERY_CONCURRENCY = 5`.
