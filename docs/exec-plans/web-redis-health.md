# Independent web Redis health check

## Objective
Detect Redis outages from the web process even when workers and scheduler are stopped.

## Scope
Add a bounded Redis connectivity check to inbox health, preserving process heartbeat reporting and independent connection failures. Do not change queue delivery or start application services.

## Verification
Exercise inbox health with injected checks and the Redis adapter against local protocol fixtures, then run typecheck, lint, relevant tests, and the production browser suite.

## Risks and blockers
Connection attempts must time out, release resources, and use the same Redis URL and credentials as queues. Browser tests must not depend on a live Redis service.

## Progress
- Completed. Typecheck, lint, 499 Node tests, and the production browser suite passed. The browser suite covers an outage with stale process heartbeats and subsequent recovery.

## Open decisions
None.
