# Real-time inbox updates

## Objective

Replace the browser's five-second full-inbox polling with pushed data updates,
normally visible within about one second. Preserve current discovery, scheduling,
extraction, assessment, filtering, and review behavior for this local single-user
application.

## Status and ownership

- Status: complete.
- Current step: none; real-time inbox streaming is implemented and verified.
- Owner: implementing agent, with user confirmation for material design choices.
- Sequence: after [operational alerts](operational-alerts.md). Reuse its health and
  notification contracts rather than reimplementing them in the transport.

## Scope and agreed behavior

- Push complete browser-safe changed listings, not merely events instructing the
  browser to fetch the whole inbox. Include new discoveries, crawl/assessment
  results and failures, stale-check changes, review actions and changes from
  another tab or CLI command.
- Send an initial current-state snapshot and recover automatically on reconnect.
  Intermediate transitions need not be replayed if current state is correct.
- Preserve client-side search/filter behavior. A listing that stops matching the
  current filter disappears immediately when its update is applied.
- Support an inbox open all day. Prevent stale/out-of-order responses or events
  from overwriting newer state, including concurrent mutation responses.
- Show a persistent warning when live freshness cannot be trusted. Keep loaded
  content visible and clear the warning only after recovery and catch-up.
- Automatically retry a disconnected live connection. Do not fall back to browser
  HTTP polling or make a broken live path look healthy.
- Carry health and notification updates as well as listings. Persisted notification
  history remains separate from transport replay/retention; reconnect must not
  produce duplicate or backlog toasts.

## Existing constraints

- SQLite is authoritative, shared by CLI, workers and web processes. Listing,
  processing-stage and assessment records jointly determine displayed state.
- `src/app/review-data.ts` builds browser-safe inbox data. Reuse that projection
  for changed listings; do not send raw saved text or candidate documents.
- `src/infra/sqlite.ts` owns schema and transactions. Changes are not confined to
  React actions or one worker, so an in-process event emitter cannot cover them.
- Redis already supports BullMQ, but a SQLite commit and Redis publication cannot
  be one atomic transaction. Redis Pub/Sub alone can silently miss a change.
- `src/app/api/inbox/[[...action]]/route.ts` currently opens/closes a store per
  request. A streaming endpoint needs deliberate connection, cancellation and
  resource ownership rather than copying that lifetime unchanged.
- Discovery can produce batches, followed by per-listing crawl and assessment
  completions. Coalesce redundant updates without delaying them indefinitely.

## Proposed direction to validate

Use server-sent events for the one-way server-to-browser connection. Keep ordinary
HTTP mutation endpoints. There is no current requirement for WebSockets.

Record revisions/changed listing identities atomically with relevant SQLite
changes. Redis can supply prompt cross-process wakeups, but committed SQLite
state must remain sufficient to discover and recover missed wakeups. A bounded
server-side consistency check may be used even though browser polling is removed.
This is an explicit tradeoff: reliable freshness needs a way to observe changes
whose publisher crashed before signaling them.

Prefer a bounded current-state revision mechanism over a general event-history
platform if it meets the guarantees below. Determine whether transactional store
methods or database triggers provide complete, maintainable write coverage. The
existing status version used for stale-check fencing is not a complete inbox
revision and must retain its original purpose.

## Implementation sequence

1. **Prove the consistency protocol before wiring the UI.** Inventory relevant
   writes and define revision scope, snapshot/cursor boundaries, changed-listing
   reads, reconnect behavior and coalescing. Present material alternatives before
   committing to one. Avoid assuming a cursor requires retaining every event.
2. Add atomic committed-change tracking and a cross-process delivery mechanism.
   Validate these invariants:
   - A committed relevant change is eventually observed even if its process dies
     before publishing to Redis; rolled-back changes are not presented as saved.
   - A snapshot and its cursor describe one consistent view. Changes during
     initial load/reconnect are reconciled rather than lost.
   - Listing payloads and cursor advancement are consistent. Reading a newer
     listing must not cause another changed listing to be skipped.
   - Old cursors, database replacement/reset, or unavailable retained state lead
     to a fresh snapshot rather than silent omissions.
   - Database/relay failure cannot leave a heartbeating stream falsely claiming
     current state. Health checks include the authoritative change source.
3. Add a cancellable, uncached SSE endpoint with bounded buffering and explicit
   resource cleanup. Share backend observation within a web process where
   practical; do not start a new independent database poller for every tab.
   Disconnect slow clients so they can recover rather than buffering without limit.
4. Integrate client reconciliation by listing ID/revision. Remove periodic inbox
   fetches and redundant post-mutation full reloads only once the live path covers
   them. Preserve filter/search state, selection, scrolling and focus. Handle
   stale mutation responses and reconnects without overwriting newer data.
5. Stream health/notification changes using the prior plan's contracts. Reconcile
   health snapshots on reconnect; deduplicate notifications by persistent identity.
6. Verify crash/reconnect cases and document the actual protocol and operating
   behavior. Update architectural and operating documentation as appropriate at
   implementation time, following their applicable guidelines.

## Out of scope

- Changing search schedules, queries, provider behavior, stage concurrency or
  assessment semantics.
- Historical event replay, exactly-once external calls, distributed event
  platforms, cloud-scale fan-out, or multi-tenant infrastructure.
- Fallback browser polling, automatic queue repair, or extra monitoring beyond
  the operational-alerts plan.

## Verification path

- SQLite tests with independent connections: all relevant write paths, transaction
  rollback, revision monotonicity, consistent snapshots and bulk changes.
- Integration tests with isolated Redis: commit followed by publisher crash,
  lost notification, Redis interruption/recovery, relay restart, multiple tabs,
  duplicate wakeups, rapid repeated changes and concurrent review/stale checks.
- Protocol tests: update during initial snapshot, reconnect during delivery,
  out-of-order client inputs, stale cursor/reset recovery, cancellation, slow
  clients and unavailable SQLite. Verify cleanup and bounded work while idle.
- Production browser tests: prompt changed-listing updates without periodic inbox
  HTTP requests; filters and selection remain correct; warning and catch-up on
  outage; no duplicate toasts or backlog replay; extended reconnect cycles without
  accumulating streams/timers. Test background-tab resume rather than promising
  one-second rendering while browsers suspend execution.
- Run `pnpm typecheck`, `pnpm check`, `pnpm test` and relevant Redis/browser tests.
  Exercise the actual Compose/Next.js streaming path for buffering and disconnects.

## Risks and blockers

- Atomic write coverage is the central correctness risk. A fast Redis connection
  does not close the SQLite-commit/publication gap.
- Heartbeats prove only what they actually check. A functioning browser stream
  must not mask a dead relay or unavailable database.
- Revision retention, reset handling and stream resources must remain bounded.
- Read transactions, synchronous SQLite calls and migration behavior need review
  for long-lived streams; avoid holding a database transaction open per connection.
- A stream warning cannot substitute for worker/scheduler availability warnings.

## Open decisions

- **Transactional tracking mechanism (resolved):** Use explicit revision updates in
  `SqliteStore` write methods inside the same SQLite transaction as each inbox-relevant
  mutation, backed by `inbox_revision_state(singleton, epoch, revision, notifications_revision, heartbeats_revision)`
  and a bounded current-state `job_revisions(job_id PRIMARY KEY, revision)` table
  (`O(jobs)` rows, no append-only change log or database triggers). Listings are not
  deleted in normal operation; status transitions update the listing's revision and
  emit its new `ReviewListing`. Database replacement or reset changes `epoch`,
  forcing a fresh snapshot.
- **Cross-process observation and cadence (resolved):** Poll SQLite's
  `inbox_revision_state` every 250ms in a single shared observer per web process
  while at least one SSE client is connected, paired with an immediate in-process
  wakeup for web-originated mutations and a 50ms coalescing window. Do not add
  Redis Pub/Sub or Streams for inbox updates. Re-evaluate operational health every
  2s (and immediately when `heartbeats_revision` changes), send SSE heartbeats
  every 15s after verifying SQLite readability, and reconnect with 500ms–5s
  exponential backoff.
- **Snapshot/cursor protocol and filtering scope (resolved):** Keep client state
  scoped to the active filter via `GET /api/inbox` on initial load, filter change,
  or epoch reset. Broadcast unfiltered per-listing change events (containing the
  full browser-safe `ReviewListing` and per-status totals) over `GET /api/inbox/stream`
  to all connected clients; each client applies its active filter to upsert
  matching listings or immediately discard/remove non-matching ones.
- **Stale-update protection (resolved):** Include the listing's monotonic `revision`
  on each `ReviewListing` and reconcile both SSE events and mutation responses by
  `revision`, removing post-mutation full-inbox reloads.

## Progress log

- 2026-11-12: Recorded requirements, investigated cross-process writes and the
  SQLite/Redis gap, and identified consistency decisions to validate. No code yet.
- 2026-11-12: Inventoried all SQLite write paths and settled the consistency
  protocol with the user: explicit transactional revision updates in `SqliteStore`,
  shared 250ms SQLite revision polling with in-process mutation wakeups (no Redis
  Pub/Sub), filtered snapshots paired with an unfiltered per-listing SSE stream,
  and per-listing `revision` guards.
- 2026-11-12: Implemented atomic SQLite revision tracking (`inbox_revision_state`
  and `job_revisions`), shared SSE stream hub (`src/app/inbox-stream.ts` and
  `/api/inbox/stream`), and client-side per-listing revision reconciliation in
  `src/app/live-inbox.tsx`. Removed periodic 5s browser polling and post-mutation
  full-inbox reloads. Verified with `pnpm typecheck`, `pnpm check`, `pnpm test`,
  `pnpm test:queue`, and `pnpm test:browser`.
