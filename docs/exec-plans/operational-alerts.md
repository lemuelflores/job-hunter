# Operational alerts and notifications

## Objective

Make actionable operational problems visible in the existing inbox, which the
single user leaves open throughout the day. Do not build a separate monitoring
dashboard. This feature is useful independently of replacing inbox polling.

## Status and ownership

- Status: complete.
- Current step: none; real-time inbox updates are tracked separately.
- Owner: implementing agent, with user confirmation for material design choices.
- Implement before [real-time inbox updates](realtime-inbox.md); initially use
  the existing inbox refresh mechanism.

## Scope and agreed behavior

### Ongoing conditions: alert blocks

- Warn when the workers process or scheduler is unavailable, even with no pending
  listings. Account for the discovery sources actually enabled in configuration.
- Clear a condition's block automatically when that condition recovers.
- Distinguish process availability from readiness to use Redis and from successful
  processing. A heartbeat is not proof that an assessment or search is progressing.
- Surface observable Redis or SQLite unavailability without producing a cascade
  of misleading secondary alerts. If the web process cannot be reached, the
  browser must show that freshness/health cannot be established.
- Keep the loaded inbox usable during failures; do not claim it is current or
  healthy when that cannot be verified.

### Occurrences: toast and persistent bell dropdown

- Record Autom/Google and Freehire search failures, including partial searches.
  Identify the source and Google ATS scope where available; explain when some
  results were retained. A successful search returning zero results is not a failure.
- Record a scheduler's failure to submit a scheduled search to its queue.
- While connected and viewing the app, new notifications produce a toast and
  remain in the dropdown. On initial load, missed notifications appear only in
  the dropdown, with an unread indicator; do not replay backlog toasts.
- Persist notifications across reloads and application restarts, including events
  produced while the browser is closed. Search failure notifications remain until
  cleared, even after subsequent successful runs.
- Provide Clear all. Do not add automatic expiry initially. Define clearing as a
  snapshot boundary so a concurrently arriving notification is not accidentally
  cleared, and keep multiple tabs consistent.
- Start with one notification per failed run. Group repeated failures only if it
  fits naturally with minimal extra logic; do not build a grouping subsystem.

Listing-specific processing failures already appear on listings. Preserve that
behavior instead of duplicating every transient retry as a global notification.

## Existing implementation and integration points

- `src/entrypoints/cli.ts` owns worker startup and shutdown; one workers process
  hosts discovery, crawl, assessment, and stale-check consumers.
- `src/entrypoints/scheduler.ts` owns cron callbacks and currently logs enqueue
  failures, then relies on a later scheduled tick.
- `src/infra/bullmq.ts` distinguishes complete, partial, and failed discovery
  delivery outcomes. Capture semantic outcomes here or through narrow callbacks;
  do not parse console output to produce notifications.
- `src/workflow/discover.ts` saves successful discoveries before throwing
  `DiscoveryPartialFailure`. Preserve its provider-independent boundaries.
- `src/infra/sqlite.ts` owns persistence; operational notifications must not rely
  solely on retained BullMQ failures or Redis Pub/Sub.
- `src/app/inbox-api.ts` and `src/app/api/inbox/[[...action]]/route.ts` expose
  browser-safe data. Keep raw provider errors, credentials, and candidate documents
  out of notification payloads.
- Compose already restarts exited workers and scheduler unless stopped. Recovery
  should clear alerts, but process restart policy does not establish readiness.

## Implementation sequence

1. **Define the minimal contract.** Choose health states (including unknown at
   startup), heartbeat/readiness signals, stale thresholds, notification fields,
   unread semantics, and a Clear all boundary. Define how failures of the health
   reporting mechanism itself appear. Compare SQLite-backed and Redis-backed
   liveness without treating either dependency's outage as proof a process exited.
2. Add notification persistence and bounded lifecycle/readiness reporting. Persist
   search and scheduler failure outcomes at their actual producers. Preserve logs
   and original errors if reporting fails; do not let reporting turn successful
   business work into a failed job. State the limits when SQLite itself is down.
3. Expose health snapshots and notifications through the existing API refresh
   path. Add the alert blocks, toast presentation, bell dropdown, unread indicator,
   and Clear all using existing UI patterns. Plan the unread/read transition
   explicitly rather than introducing per-user infrastructure.
4. Verify recovery and browser behavior, then document the implemented operational
   contract. Keep the snapshot and notification identities reusable by the later
   live-delivery plan without requiring that transport now.

## Out of scope

- Real-time transport; handled in the separate plan.
- Authentication, tenants, cloud deployment, external alert services, or a
  monitoring dashboard.
- Automatic rerunning of failed paid searches, generalized upstream-service
  probing, or heuristics claiming a running worker is stuck.
- Detection or automatic repair of missing listing queue handoffs; see the
  [technical-debt tracker](tech-debt-tracker.md).

## Verification path

- Unit/application tests with real in-memory SQLite: persistent notifications,
  partial failure with saved discoveries, safe browser payloads, Clear all races,
  and notification/reporting failures preserving original business outcomes.
- Controlled-clock tests: startup unknown state, unavailable workers/scheduler
  with no pending work, readiness loss, recovery, and dependency failures.
- Isolated Redis queue tests: failed search delivery, failed scheduler submission,
  worker restart/reconnect, and no accidental paid-search retries.
- Production browser tests: persistent blocks disappear on recovery; toast plus
  dropdown for new events; backlog does not replay toasts; reload persistence;
  unread behavior; Clear all and multiple tabs; keyboard/focus accessibility.
- Run `pnpm typecheck`, `pnpm check`, `pnpm test`, and relevant opt-in queue and
  browser tests. Do not use paid external calls for default tests.

## Risks and blockers

- A process cannot reliably report its own death; observers must expire its last
  signal. Detection takes a bounded interval, not zero time.
- Liveness and consumer readiness are different. An independent heartbeat timer
  must not keep declaring failed consumers healthy.
- When SQLite cannot accept writes, durable failure history cannot be guaranteed
  through SQLite alone. Show an honest current warning rather than promising a
  second durable failure system.
- Error strings may contain sensitive upstream data; sanitize and bound them.
- Notification retention is deliberately manual initially. Revisit only if it
  causes an observed problem, rather than adding cleanup machinery preemptively.

## Open decisions

- SQLite heartbeats run every 10 seconds and expire after 30 seconds, with a
  30-second unknown grace when no heartbeat has ever been seen. Worker readiness
  requires all enabled consumers to be running and unpaused; scheduler readiness
  requires scheduled tasks to remain active. Redis connection readiness is
  reported separately. A missing heartbeat cannot distinguish process failure
  from failed reporting; an unavailable SQLite API makes health unknown.
- Opening the bell marks the current notification snapshot read across tabs;
  notifications arriving after that snapshot remain unread.
- Use persistent condition blocks above the inbox, plus a header bell with a
  dropdown and brief toasts for newly arriving failures. Preserve keyboard and
  smaller-screen access while optimizing for the all-day desktop inbox.
- Failure notification persistence is best-effort: a crash before the write or
  an unavailable SQLite database can lose an occurrence. No exactly-once delivery
  is claimed.

## Progress log

- 2026-11-12: Selected SQLite-backed heartbeats with separately reported Redis
  readiness and snapshot-bounded, cross-tab read behavior for the bell. Notification
  persistence is the first implementation slice.
- 2026-11-12: Added durable structured notifications with monotonic identities and
  snapshot-bounded read and clear operations. Producer, health, API and UI wiring
  remain outstanding.
- 2026-11-12: Wired discovery and scheduler failure reporting, process and Redis
  health, inbox alerts, unread notification history and live toasts. Verified the
  default suite, isolated Redis queue suite, and production browser tests, including
  failure recovery and cross-tab snapshot behavior.
- 2026-11-12: Recorded agreed behavior and investigated current producers,
  lifecycle, failure logging, and persistence boundaries. No implementation yet.
