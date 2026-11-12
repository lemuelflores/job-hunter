# Architecture

Job Hunter is a local, single-user application for discovering job listings,
assessing them against a candidate's CV and preferences, and organizing the
results. It is one TypeScript application with separate CLI, scheduler, worker,
and web execution roles—not a collection of independent services.

This guide describes the current design. See [README.md](README.md) for setup,
commands, and everyday operation. Provider contracts and edge cases live beside
their implementations and tests.

## System at a glance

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
consumers. The web process
reads saved results, changes review status, and requests explicit retries; it
does not run assessments.

Google, Freehire, and manually submitted URLs feed the same crawl-first pipeline.
Crawling uses a registered ATS's public API when available; otherwise it tries
HTML structured job data before Firecrawl. Native API failures never trigger a
scraping fallback. The single holistic assessment uses saved source text, not
search snippets or Freehire descriptions, which may be truncated.

## Code map and dependency boundaries

| Module | Responsibility and useful landmarks |
| --- | --- |
| `src/core/` | Provider-independent listings, decisions, and stages. Start with `listing.ts` and `stages.ts`. Imports no outer layer. |
| `src/integrations/` | External capabilities: `search/`, `ats/`, `llm/`, and Firecrawl. Owns HTTP contracts, validation, rendering, and provider-specific policy; imports no workflow, storage, queue, or entrypoint code. |
| `src/workflow/` | Application operations: discovery, crawl, assessment, manual backfill, and review orchestration. Owns readiness checks, checkpoint reuse, persistence, and downstream handoff. |
| `src/infra/` | `sqlite.ts` owns schema, migrations, transactions, stage transitions, inbox revisions, operational heartbeats, and notification persistence. `bullmq.ts` owns delivery, retries, failure reconciliation, and recovery. `candidate-documents.ts` loads the private CV and profile. |
| `src/entrypoints/` | `compose.ts` assembles the ATS registry and lazy concrete dependencies. CLI, scheduler, and worker adapters own process wiring and lifecycle, not business logic. |
| `src/app/` | Next.js React inbox, Node route handlers, SSE stream hub (`inbox-stream.ts`), request validation, and the mapping from saved data to browser-safe results. `src/proxy.ts` enforces local Host checks. |

Workflows receive integration capabilities and the concrete `SqliteStore`; there
is deliberately no generic repository layer. They do not import concrete
providers, BullMQ, or entrypoints. Discovery and crawl own downstream dispatch
through `EnqueueStage`; infrastructure supplies delivery and failure-sync
callbacks. This keeps the same application operations callable outside workers.

Provider code is co-located by feature. An ATS module owns its URL identity rules,
definition, optional API client, and extraction policy. Low-level HTTP functions
validate the fields the application interprets and return typed data; they do not
perform persistence or orchestration.

## Where to make changes

- **Add an ATS:** implement its definition in `src/integrations/ats/` and register
  it in `ATS_DEFINITIONS` in `src/entrypoints/compose.ts`. CLI choices, Google
  scopes, discovery queues, and scheduler/worker fan-out derive from that registry;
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

Next.js serves the inbox from SQLite and pushes committed listing, notification,
and health updates over Server-Sent Events. The browser never receives candidate
documents or saved listing text as raw inputs.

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
  independently of those heartbeats.
  A SQLite outage can prevent durable notification recording. Reporting errors
  must not change discovery or scheduling outcomes.
- **Stale checks are fenced:** SQLite persists sweep progress, pacing and provider
  cooldowns independently of queue delivery. Late results cannot overwrite a
  later claim or review decision.
- **Live inbox updates track committed SQLite revisions:** `SqliteStore` advances
  a monotonic revision atomically with inbox-visible listing, notification, and
  heartbeat writes. A shared observer in the web process polls SQLite revisions
  and streams unfiltered browser-safe changed listings, notifications, and health
  over SSE without relying on Redis Pub/Sub; clients reconcile updates by
  per-listing revision, apply active filters locally, and catch up from SQLite on
  reconnect.
- **Concurrency is per queue:** the crawl queue admits two active tasks; other
  queues admit one each. Firecrawl requests share a configurable limit within a
  process, including stale checks, but not across processes. Consumers share
  process resources and drain active work before shutdown. OAuth refresh
  coordination is process-local; additional worker
  processes require reconsidering shared credential writes and token rotation.

Discovery provenance is preserved across rediscovery. Root `discovery.ts` contains
search settings; the private `cv.md` and `candidate-profile.md` supply candidate
evidence and preferences. The worker rereads them before each assessment; prompts
belong to the application.

## Trust and deployment boundaries

The application assumes one trusted local user. The web UI has no login;
loopback exposure, Host checks, and same-origin mutation checks are not a public
service authentication scheme. Listing/model text is untrusted: integrations
validate interpreted fields, prompts separate all three input documents from instructions,
and the browser renders text rather than listing-supplied HTML.

Compose can run the application roles alongside Redis and self-hosted Firecrawl
with its browser service; Firecrawl can instead be remote. Application processes
share the checkout, SQLite file, and OAuth credentials. SQLite, Redis, and credentials have separate persistence
and backup needs; Redis is not a replacement for domain storage. Secrets and
credentials and candidate documents are local plaintext files and must remain
private. All application containers share the checkout and can access those
files; browser access is restricted separately. Root `discovery.ts` is executable,
trusted configuration. Unmatched listing URLs reach the application process and
the scraper; neither is an SSRF protection boundary. Their network access must
remain within trusted deployment boundaries.

The ChatGPT subscription integration uses unofficial endpoints, and some public
ATS APIs are undocumented. Keep upstream assumptions inside their adapters.

## Verification strategy

The default Node test suite exercises application operations directly with real
in-memory SQLite and real adapters, replacing external HTTP and credential
loading. It needs neither Redis nor paid calls. Separate opt-in tests exercise
queue delivery and recovery against isolated Redis namespaces and smoke-test the
production web UI in a browser. Browser-state tests alone cannot establish real
rendering, scroll, or focus behavior. See the README and `package.json` for test
commands.
