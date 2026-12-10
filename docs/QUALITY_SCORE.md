# QUALITY_SCORE.md

This document tracks whether the repository is getting stronger or weaker over
time across product domains and architectural layers.

## Grading Scale

- `A`: verified, legible, stable, boundaries enforced
- `B`: working with minor gaps or tracked technical debt
- `C`: partially working, notable confusion or instability
- `D`: broken, unsafe, or structurally unclear

## Product Domains

| Domain | Grade | Verification | Agent Legibility | Test Stability | Key Gaps | Last Updated |
| --- | --- | --- | --- | --- | --- | --- |
| Discovery (`google`, `freehire`, manual URL) | `A` | Unit + workflow + queue tests (`test/google.test.mjs`, `test/freehire.test.mjs`, `test/manual-url.test.mjs`, `test/workers.queue.mjs`) | High (`ATS_DEFINITIONS` registry drives fan-out) | High | Autom HTTP 429/502–504 per-page retry coverage (`TD-005`) | 2026-11-13 |
| Extraction & Crawl (`ats/`, `structured-data.ts`, `firecrawl.ts`) | `B` | Adapter tests per ATS + `test/structured-data.test.mjs` + `test/firecrawl.test.mjs` | High (co-located ATS modules, clear fallback order) | High | Firecrawl 403/401 anti-bot responses mark crawl `terminal` (`TD-003`); crawl vs stale-check Firecrawl slot priority (`TD-004`) | 2026-11-13 |
| Holistic Assessment (`assessment.ts`, `llm/`, `assess-job.ts`) | `B` | Schema, prompt, transport, workflow, gate and queue suites (`test/assessment-*.test.mjs`, `test/llm-rate-classification.test.mjs`, `test/workers.queue.mjs`) | High (strict Valibot schema, isolated prompt inputs) | High | Duplicate in-flight token spend (`TD-006`); live ChatGPT provider acceptance tracked separately | 2026-11-16 |
| Stale-Check Sweeps (`stale-check.ts`, `sqlite.ts`) | `A` | `test/stale-check.test.mjs`, `test/stale-sweep.test.mjs`, `test/stale-worker.queue.mjs` | High (SQLite-fenced sweep, lease, and provider backoff) | High | Shares in-process `FIRECRAWL_CONCURRENCY` FIFO queue with active crawls (`TD-004`) | 2026-11-13 |
| Review Inbox & Live Stream (`src/app/`) | `A` | `test/inbox-api.test.mjs`, `test/inbox-stream.test.mjs`, `test/inbox-revisions.test.mjs`, `test/v2/review.spec.ts`, `test/web-next.browser.mjs` | High (transactional SQLite revisions + SSE hub) | High | None currently blocking | 2026-11-13 |
| Operational Health & Recovery (`heartbeat.ts`, `redis-health.ts`, `bullmq.ts`) | `A` | `test/operational-health.test.mjs`, `test/redis-health.test.mjs`, `test/heartbeat.test.mjs`, `test/notifications.test.mjs`, `test/workers.queue.mjs` | High (explicit health states and snapshot-bounded notifications) | High | Missing SQLite-to-BullMQ handoff requires manual `repair` unless rediscovered (`TD-001`) | 2026-11-13 |

## Architectural Layers

| Layer | Grade | Boundary Enforcement | Agent Legibility | Key Gaps | Last Updated |
| --- | --- | --- | --- | --- | --- |
| `src/core/` (Domain types & schemas) | `A` | Zero outer-layer imports; strict Valibot schemas | High | Legacy `location` and `stack` stage literals retained in `StoredStage` for SQLite migration compatibility | 2026-11-13 |
| `src/integrations/` (ATS, Search, LLM, Firecrawl) | `A` | Imports only `src/core/` and integration utilities; no workflow/storage imports | High | Upstream ATS contracts require adapter maintenance; the ChatGPT plan migration still needs live acceptance | 2026-11-16 |
| `src/workflow/` (Application operations) | `A` | Dependency-injected capabilities + `SqliteStore`; no BullMQ or provider imports | High | Post-commit `enqueue()` is non-transactional with SQLite (`TD-001`) | 2026-11-13 |
| `src/infra/` (SQLite, BullMQ, Config, Docs) | `A` | Centralizes SQLite transactions, migrations, revisions, and BullMQ lifecycle | High | `src/infra/sqlite.ts` is large (~1,280 lines) and must update revision tables on every inbox-visible write | 2026-11-13 |
| `src/entrypoints/` (CLI, Scheduler, Workers, Compose) | `A` | Thin wiring layer around `compose.ts` and `citty` CLI definitions | High | OAuth token refresh coordination is process-local | 2026-11-13 |
| `src/app/` & `src/proxy.ts` (Next.js UI, API, SSE) | `A` | Browser-safe projections (`review-data.ts`), Valibot wire contracts (`operational-contract.ts`), loopback `Host` & `Origin` checks | High | None currently blocking | 2026-11-13 |

## Benchmark Snapshots

| Date | Harness Variant | Completion Rate | Retries | Defects Before Review | Notes |
| --- | --- | --- | --- | --- | --- |
| 2026-11-12 | Operational alerts & notifications (`docs/exec-plans/operational-alerts.md`) | 100% | 0 | 0 | Default Node suite, isolated Redis queue suite, and production browser tests passed. |
| 2026-11-12 | Real-time SSE inbox (`docs/exec-plans/realtime-inbox.md`) | 100% | 0 | 0 | Replaced 5s HTTP polling with SQLite-revision SSE stream; all Node, queue, and browser suites passed. |
| 2026-11-13 | Independent web Redis health check (`docs/exec-plans/web-redis-health.md`) | 100% | 0 | 0 | Typecheck, Biome check, 499 Node tests, and production browser suite passed. |
| 2026-11-13 | Two-zone report brief & persistent selection across status changes (`docs/exec-plans/completed/2026-11-13-inbox-report-and-triage-ux.md`) | 100% | 0 | 0 | Typecheck, Biome check, `impeccable detect` (0 findings), 511 Node tests, 40 Playwright UI tests, and 21 production Next.js browser tests passed. |
| 2026-11-13 | Shared `google` discovery queue at concurrency 5 (`docs/exec-plans/completed/2026-11-13-google-discovery-queue-concurrency.md`) | 100% | 0 | 0 | Typecheck, Biome check, 511 Node tests, and 35 isolated Redis queue tests (`pnpm test:queue`) passed. |
| 2026-11-15 | Inbox card selection render isolation | 100% | 0 | 0 | Typecheck, Biome, 516 Node tests and browser suite passed; a large-inbox regression guards against reformatting unchanged cards. Local development selection commits measured 29–47ms after, versus 260–620ms before (1,208 cards; headless Chromium). |
| 2026-11-19 | Autom payment-required alert | 100% | 0 | 0 | Typecheck, Biome, 582 Node tests, 41 queue tests, 41 Playwright tests, and 23 production browser tests passed. |
| 2026-12-10 | Ashby board-name case matching | 100% | 0 | 0 | Regression reproduced the GigaML error before the fix; typecheck, Biome, and all 583 Node tests passed after it. Extraction also succeeded with a live Ashby board response. |
| 2026-12-10 | Inbox selection after Stale or Applied | 100% | 1 | 0 | Both browser regressions reproduced the jump before the fix and passed after it. Typecheck, Biome, 583 Node tests, 41 Playwright UI tests, and all 25 production browser tests passed; the existing query-string test failed once and passed on rerun. |
| 2026-12-10 | Independent inbox filters and report selection | 100% | 0 | 0 | Browser and snapshot assertions failed before the refactor. Typecheck, Biome, 583 Node tests, 41 Playwright UI tests, and 25 production browser tests passed. Coverage includes a filtered-out report, zero matches, reload, and Back after triage. |

## Simplification Log

| Date | Component Removed | Outcome | Decision |
| --- | --- | --- | --- |
| 2026-11-10 | Separate `location-check` and `tech-check` LLM workflow stages | Replaced with a single holistic `assessment` stage over saved listing text; reduced queue hops and improved verdict coherence | Keep removed (retain legacy SQLite column/stage names only for upgrade compatibility) |
| 2026-11-12 | 5-second browser HTTP full-inbox polling and post-mutation full reloads | Replaced with SSE revision stream (`/api/inbox/stream`) and per-listing revision reconciliation (`src/app/live-inbox.tsx`) | Keep removed |
