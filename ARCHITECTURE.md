# Architecture

Job Hunter is a local, single-user application for discovering job listings,
assessing them against a candidate's CV and preferences, and organizing the
results. It is one TypeScript application with separate CLI, scheduler, worker,
and web execution roles—not a collection of independent services.

This file is the top-level map of the system. See [README.md](README.md) for
setup and everyday operation, and route into `docs/` for product specifications,
design decisions, reliability contracts, and security boundaries.

## System Shape

- **Product:** Job Hunter (local job discovery, extraction, LLM assessment, and review inbox)
- **Primary user workflow:** Discover roles via scheduled/manual search -> extract full listing text -> evaluate fit against `cv.md` and `candidate-profile.md` -> triage and review in a live browser inbox
- **Runtime surfaces:** CLI (`src/entrypoints/cli.ts`), cron scheduler (`src/entrypoints/scheduler.ts`), BullMQ workers (`src/entrypoints/workers.ts`), and Next.js web UI/API (`src/app/`)
- **Source of truth for product behavior:** `docs/product-specs/index.md`

```text
discovery.ts + environment
         |
CLI / scheduler --> discovery queues --> search providers
                              |
                              v
                       SQLite: listing URLs
                              |
                         crawl queue
                              |
            public ATS API / JSON-LD / Firecrawl
                              |
                              v
                       SQLite: saved text
                              |
                       assessment queue
                              |
                  LLM <-- CV + candidate profile
                              |
                              v
             SQLite: assessments and review status <--> Next.js UI and API <--> Browser
```

SQLite is authoritative for listings, assessments, and processing state. BullMQ
and Redis deliver work; listing-stage payloads carry IDs rather than listing text
or model results. The scheduler only produces discovery tasks. A shared workers
process runs discovery, extraction, assessment, and scheduled stale-check
consumers. The web process reads saved results, streams committed revisions over
Server-Sent Events, changes review status, and requests explicit retries; it does
not run assessments.

Google, Freehire, and manually submitted URLs feed the same crawl-first pipeline.
Crawling uses a registered ATS's public API when available; otherwise it tries
HTML structured job data before Firecrawl. Native API failures never trigger a
scraping fallback. The single holistic assessment uses saved source text, not
search snippets or Freehire descriptions, which may be truncated.

## Domain Map

| Domain | Purpose | Primary Entry Points | Related Spec |
| --- | --- | --- | --- |
| Discovery | Search ATS boards via Google/Autom and Freehire, normalize URLs, and persist newly discovered listings | `src/integrations/search/`, `src/workflow/discover.ts`, `src/entrypoints/scheduler.ts` | `docs/product-specs/discovery-and-extraction.md` |
| Extraction & Stale Check | Extract canonical listing text/metadata via public ATS APIs, JSON-LD, or Firecrawl; sweep active listings for 404/410 expiration | `src/integrations/ats/`, `src/integrations/structured-data.ts`, `src/integrations/firecrawl.ts`, `src/workflow/crawl.ts`, `src/workflow/stale-check.ts` | `docs/product-specs/discovery-and-extraction.md` |
| Holistic Assessment | Evaluate saved listing text against `cv.md` and `candidate-profile.md` using a strict structured report contract | `src/core/assessment.ts`, `src/integrations/llm/`, `src/workflow/assess-job.ts`, `src/workflow/backfill-assessments.ts` | `docs/product-specs/holistic-assessment.md` |
| Review Inbox & Live Stream | Serve filtered snapshots, stream committed SQLite revisions via SSE, manage review status, and trigger manual adds or retries | `src/app/review-inbox.tsx`, `src/app/live-inbox.tsx`, `src/app/inbox-api.ts`, `src/app/inbox-stream.ts`, `src/workflow/add-manual-listing.ts` | `docs/product-specs/review-inbox-and-alerts.md` |
| Operational Health & Alerts | Persist worker/scheduler heartbeats and search/enqueue failure notifications; probe Redis directly from the web process | `src/entrypoints/heartbeat.ts`, `src/entrypoints/operational-report.ts`, `src/infra/redis-health.ts`, `src/app/operational-health.ts`, `src/app/operational-alerts.tsx` | `docs/product-specs/review-inbox-and-alerts.md` |

## Layer Model

Use a fixed directional layer model so modules do not accumulate ad hoc cross-imports:

`src/core -> src/integrations -> src/workflow -> src/infra -> src/entrypoints | src/app`

| Module | Responsibility and useful landmarks |
| --- | --- |
| `src/core/` | Provider-independent listings, assessments, decisions, stale-check rules, and stages. Start with `listing.ts`, `assessment.ts`, and `stages.ts`. Imports no outer layer. |
| `src/integrations/` | External capabilities: `search/`, `ats/`, `llm/`, `structured-data.ts`, and `firecrawl.ts`. Owns HTTP contracts, Valibot validation, rendering, and provider-specific policy; imports no workflow, storage, queue, or entrypoint code. |
| `src/workflow/` | Application operations: discovery, crawl, assessment, stale-check, manual URL add, backfill, and review orchestration. Owns readiness checks, checkpoint reuse, persistence, and downstream handoff. |
| `src/infra/` | `sqlite.ts` owns schema, migrations, transactions, stage transitions, inbox revisions, operational heartbeats, and notification persistence. `bullmq.ts` owns delivery, retries, failure reconciliation, and recovery. `candidate-documents.ts` loads the private CV and profile. |
| `src/entrypoints/` | `compose.ts` assembles the ATS registry and lazy concrete dependencies. `cli.ts`, `scheduler.ts`, and `workers.ts` own process wiring and lifecycle, not business logic. |
| `src/app/` | Next.js React inbox, Node route handlers, SSE stream hub (`inbox-stream.ts`), request validation, and the mapping from saved data to browser-safe results (`review-data.ts`). `src/proxy.ts` enforces local Host checks. |

## Hard Dependency Rules

- **Lower layers never import higher layers:** `src/core/` imports nothing from outer layers; `src/integrations/` imports only `src/core/` and sibling integration helpers.
- **Workflows stay transport- and provider-agnostic:** `src/workflow/` receives integration capabilities, `EnqueueStage` callbacks, and the concrete `SqliteStore` (there is deliberately no generic repository abstraction), and never imports concrete providers, BullMQ, or entrypoints.
- **Provider co-location:** Each ATS module in `src/integrations/ats/` owns its URL identity rules, definition, optional public API client, and extraction policy. Register new providers in `ATS_DEFINITIONS` in `src/entrypoints/compose.ts` rather than adding per-provider branches to workflows or entrypoints.
- **Browser boundary isolation:** `src/app/` never exposes candidate documents (`cv.md`, `candidate-profile.md`), OAuth credentials (`.auth.json`), or raw `listing_text` to the browser. All browser payloads flow through `src/app/review-data.ts` and `src/app/operational-contract.ts`.
- **New dependencies:** Must be justified in the active execution plan or design doc before installation.

## Cross-Cutting Interfaces

| Concern | Approved Boundary | Notes |
| --- | --- | --- |
| Persistence & revisions | `src/infra/sqlite.ts` (`SqliteStore`) | Single-file SQLite (`jobs.sqlite`) with transactional stage completion and monotonic `inbox_revision_state` / `job_revisions` updates. |
| Queue delivery & retries | `src/infra/bullmq.ts` (`ReviewQueues`, `DiscoveryQueue`) | Stage payloads carry listing IDs (`jobId: 'listing-${id}'`). `syncFailures` reconciles exhausted BullMQ jobs with SQLite stage state. |
| LLM auth & prompts | `src/integrations/llm/` | ChatGPT OAuth token management in `chatgpt/auth.ts` (`.auth.json`); Gemini and Groq via API keys. Prompts isolate untrusted inputs. |
| External scraping & APIs | `src/integrations/ats/`, `structured-data.ts`, `firecrawl.ts` | Native ATS API when registered; otherwise JSON-LD before Firecrawl (`FIRECRAWL_CONCURRENCY` per-process semaphore). |
| Operational health & logs | `src/entrypoints/heartbeat.ts`, `src/infra/worker-diagnostics.ts`, `src/infra/redis-health.ts` | 10s SQLite heartbeats (`workers`, `scheduler`), structured worker failure diagnostics, and bounded direct Redis probes in web. |
| Local access guardrails | `src/proxy.ts`, `src/app/local-access.ts` | Loopback `Host` validation on all web requests and same-origin `Origin` checks on state-mutating HTTP requests. |

## Where to make changes

- **Add an ATS:** implement its definition in `src/integrations/ats/` and register
  it in `ATS_DEFINITIONS` in `src/entrypoints/compose.ts`. CLI choices, Google
  scopes, and scheduler/worker fan-out derive from that registry;
  do not add per-provider branches to entrypoints or workflows.
- **Change discovery:** use `src/integrations/search/` for upstream requests and
  URL acceptance, and `src/workflow/discover.ts` for persistence and handoff.
- **Change extraction:** use the ATS module, `src/integrations/structured-data.ts`,
  or `src/integrations/firecrawl.ts` for source-specific behavior;
  `src/workflow/crawl.ts` owns strategy selection and checkpointing. Shared
  contracts and page errors live in `src/integrations/extraction.ts`.
- **Change stale checks:** `src/workflow/stale-check.ts` selects extractors and
  classifies availability; `src/infra/sqlite.ts` owns sweep, pacing, and provider
  cooldown state, while `src/infra/bullmq.ts` delivers checks.
- **Change assessments:** prompts and authentication belong in
  `src/integrations/llm/`, the persisted response contract in
  `src/core/assessment.ts`, and readiness in `src/workflow/assess-job.ts`.
- **Change storage or recovery:** start in `src/infra/sqlite.ts` or `bullmq.ts`,
  respectively. Keep domain checkpoints separate from delivery state.
- **Change review UI/API:** start in `src/app/`. The React inbox loads filtered
  snapshots and streams live updates from the route handlers; request validation,
  status updates, and retries remain on the server.

## State, failure, and concurrency invariants

- **Three separate state dimensions:** processing checkpoints, model decisions,
  and user review status are not interchangeable. Hiding or restoring a listing
  does not enqueue processing.
- **Checkpoints survive redelivery:** saving a result and completing its stage is
  one SQLite transaction. Completed work is reused, not overwritten. Rediscovery
  does not reset saved text, decisions, review status, or exhausted stages.
- **Listing identity is fill-only:** Freehire supplies discovery identity; native
  ATS responses and structured job data can supply identity. Assessment fills
  remaining blanks at its checkpoint. Existing non-empty values and the first
  discovery source survive rediscovery and reassessment; historical assessments
  are not copied into listing fields automatically. An explicit identity backfill
  fills blanks from saved assessments without scheduling work.
- **Historical work is opt-in:** migration and rediscovery do not create new
  assessment work for old listings. Backfill explicitly selects eligible saved
  text rather than converting historical decisions into assessments.
- **Delivery is not a transaction with SQLite:** a crash can leave saved work
  without its downstream enqueue, or repeat an external call before its result is
  saved. Operations must remain checkpoint-aware; `repair` restores missing
  pending delivery without granting failed stages more attempts.
- **Assessment gate:** SQLite persists provider-wide cooldowns, pauses, and
  fenced recovery probes; the assessment worker reconciles BullMQ delivery to
  that state. Provider limits and credential failures defer listings without
  consuming their retry budgets. Explicit resume tests one eligible listing.
- **Failures have different meanings:** transient extraction/model failures use
  bounded delivery retries. Permanent listing-page failures terminate crawling
  and block assessment. Explicit retry resets an exhausted stage without letting
  stale delivery failures undo the reset.
- **Partial discovery is useful:** successful pages are saved and dispatched
  before reporting a later-page failure. Discovery runs are not automatically
  retried as a whole, because repeating paid searches has a cost.
- **Operational reporting is best-effort:** workers and scheduler persist
  heartbeats and structured search-failure notifications in SQLite. Heartbeats
  distinguish process readiness from Redis connectivity, not successful work;
  missing reports cannot distinguish a stopped process from failed reporting.
  The web process also checks Redis directly with a bounded connection attempt,
  independently of those heartbeats. A SQLite outage can prevent durable
  notification recording. Reporting errors must not change discovery or
  scheduling outcomes.
- **Autom payment state:** SQLite stores the provider-wide payment condition
  independently of notification history. A request-generation fence prevents
  older in-flight successes from clearing a later HTTP 402.
- **Stale checks are fenced:** SQLite persists sweep progress, pacing, and provider
  cooldowns independently of queue delivery. Late results cannot overwrite a
  later claim or review decision.
- **Live inbox updates track committed SQLite revisions:** `SqliteStore` advances
  a monotonic revision atomically with inbox-visible listing, notification, and
  heartbeat writes. A shared observer in the web process polls SQLite revisions
  and streams unfiltered browser-safe changed listings, notifications, and health
  over SSE without relying on Redis Pub/Sub; clients reconcile updates by
  per-listing revision, apply active filters locally, and catch up from SQLite on
  reconnect.
- **Concurrency is per queue:** the Google discovery queue admits five active
  ATS searches, the crawl queue admits two active tasks, and other queues admit
  one each. Firecrawl requests share a configurable limit within a
  process, including stale checks, but not across processes. Consumers share
  process resources and drain active work before shutdown. OAuth refresh
  coordination is process-local; additional worker processes require
  reconsidering shared credential writes and token rotation.

## Trust and deployment boundaries

The application assumes one trusted local user. The web UI has no login;
loopback exposure, Host checks, and same-origin mutation checks are not a public
service authentication scheme. Listing/model text is untrusted: integrations
validate interpreted fields, prompts separate all three input documents from
instructions, and the browser renders text rather than listing-supplied HTML.
See `docs/SECURITY.md` for detailed security rules.

Compose can run the application roles alongside Redis and self-hosted Firecrawl
with its browser service; Firecrawl can instead be remote. Application processes
share the checkout, SQLite file, and OAuth credentials. SQLite, Redis, and
credentials have separate persistence and backup needs; Redis is not a
replacement for domain storage.

## Current Hot Spots

- **SQLite write coverage for live revisions (`src/infra/sqlite.ts`):** Every
  inbox-visible mutation must advance `inbox_revision_state` and `job_revisions`
  inside the same transaction so the SSE stream never misses a committed change.
- **SQLite-to-BullMQ handoff gap (`src/workflow/` and `src/infra/bullmq.ts`):**
  Commits happen before queue dispatch; stage generations, idempotent task IDs,
  and `repair` must remain aligned (see `TD-001` in
  `docs/exec-plans/tech-debt-tracker.md`).
- **Upstream rate-limit and anti-bot behavior (`src/integrations/`):** LLM
  provider limits and non-404/410 Firecrawl 403/401 responses (`TD-003`)
  require careful distinction between transient provider faults and permanent
  listing failures.

## Verification strategy

The default Node test suite (`pnpm test`) exercises application operations
directly with real in-memory SQLite and real adapters, replacing external HTTP
and credential loading. It needs neither Redis nor paid calls. Separate opt-in
tests exercise queue delivery and recovery against isolated Redis namespaces
(`pnpm test:queue`) and verify the production web UI in a real browser
(`pnpm test:browser`). See `docs/RELIABILITY.md` for operational verification.

## Change Checklist

When you touch architecture-relevant code:

1. Update this file if the domain map, module responsibilities, invariants, or allowed boundaries changed.
2. Update the related design doc in `docs/design-docs/` if the architectural reasoning changed.
3. Update `docs/generated/db-schema.md` if `src/infra/sqlite.ts` schema definitions or migrations changed.
4. Add or update an executable test or check if the rule should be enforced mechanically.
