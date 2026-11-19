# Autom payment-required alert

## Objective

Show a persistent inbox alert when Autom reports HTTP 402, independently of
individual search-failure notifications.

## Scope and decisions

- Recognize HTTP 402 from the response status, not untrusted error text.
- Persist the condition and stream changes using the existing health mechanism.
- A later successful Autom request clears the condition; transient failures do
  not change it. Concurrent older successes must not erase a newer failure.
- Preserve notification history and existing paid-search retry behavior.
- Do not infer historical 402 failures from generic notifications.

## Verification path

Regression tests cover provider classification, persistence and ordering,
notification independence, health streaming, and browser presentation. Run
typecheck, check, default tests, queue tests, and production browser tests.

## Risks and blockers

Searches overlap and may return out of order; recovery needs a reliable fence.
Reporting remains best-effort if SQLite is unavailable.

## Progress log

- 2026-11-19: Baseline typecheck, check, and 576 tests passed. Existing
  neighboring search and operational reporting tests passed.
- 2026-11-19: Implemented HTTP status observation, SQLite generation fencing,
  streamed health and the existing alert panel; targeted integration and SSE
  tests passed. Queue suite passed (41 tests). Production browser verification
  passed (41 Playwright and 23 Node browser tests). Typecheck, check and the
  default suite passed (582 tests).
  Next.js initially stopped the browser build to advise a security upgrade;
  retrying as directed without changing dependencies.

## Open decisions

None.
