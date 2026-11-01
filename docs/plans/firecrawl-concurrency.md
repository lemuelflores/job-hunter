# Firecrawl concurrency

## Objective

Allow two crawl deliveries at once while limiting Firecrawl requests to two per process.

## Scope

Coordinate crawl and stale-check requests in the shared worker process. Separate
processes and other users of the same Firecrawl account are outside the limit.

## Verification

Exercise concurrent requests, cancellation and failure recovery with controlled
I/O; test crawl delivery against Redis; run typecheck, lint and the default suite.

## Risks and blockers

The Firecrawl account limit is not shared across separate processes. Queue tests
require an isolated Redis instance. Waiting requests must respect cancellation.

## Progress

- Complete: added the request limit and two concurrent crawl deliveries.
- Verified the default and Redis queue suites, typecheck and lint.

## Open decisions

None. Use a fixed limit of two and retain independent limits for other queues.
