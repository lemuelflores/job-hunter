# Core Beliefs

## Agent-First Operating Beliefs

- The repository is the system of record for agents and humans alike.
- `AGENTS.md` is a short router into durable docs, not an encyclopedia.
- Runnable verification evidence matters more than confidence from reading code.
- One bounded slice is better than many half-finished changes.
- Repeated review feedback should become mechanical checks, tests, or lint rules.
- Cleanup and simplification are part of shipping, not afterthoughts.
- If an agent cannot discover a fact in-repo, treat that fact as operationally unavailable.

## Job Hunter Architectural Tenets

- **SQLite is authoritative; queues are for delivery:** Domain state (`jobs`, `job_stages`, `job_assessments`, revisions, notifications, heartbeats) lives in `jobs.sqlite`. BullMQ and Redis carry stage task IDs, not domain payloads.
- **Checkpoints are atomic, idempotent, and fill-only:** Saving stage output and marking the stage `complete` happen in a single SQLite transaction. Rediscovery and redelivery reuse completed checkpoints and never overwrite existing non-empty listing identity (`company`, `title`, `location`, first `source`).
- **No silent quality degradation:** Registered ATS integrations use their public JSON APIs and never fall back to HTML scraping when an API call fails. Holistic assessments always evaluate saved source text rather than truncated search snippets.
- **Dependency inversion without boilerplate:** Workflows accept functional capabilities (`SearchListings`, `CrawlExtractors`, `AssessmentReviewer`, `EnqueueStage`) and the concrete `SqliteStore`, keeping `src/workflow/` independent of BullMQ, HTTP clients, and Next.js while exercisable against real in-memory SQLite in `pnpm test`.
- **Honest operational state:** Heartbeats, Redis connectivity probes, and SSE cursors report only what they actually verify. When freshness cannot be guaranteed, the inbox remains readable and surfaces an explicit warning rather than masking the outage.
