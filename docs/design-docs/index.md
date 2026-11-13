# Design Docs Index

Use this index as the discoverable map of design decisions and architectural
rationale for Job Hunter.

## Accepted

- `core-beliefs.md`: agent-first operating beliefs and durable Job Hunter engineering norms
- `../exec-plans/operational-alerts.md`: SQLite heartbeat, direct Redis probe, and snapshot-bounded notification design
- `../exec-plans/realtime-inbox.md`: transactional SQLite revision tracking (`inbox_revision_state`, `job_revisions`) and SSE stream reconciliation design

## Proposed

- None currently open. See `../exec-plans/tech-debt-tracker.md` for deferred design investigations (`TD-001` through `TD-006`).

## Deprecated

- Multi-stage LLM evaluation (`location` check followed by `stack` check): superseded by single holistic assessment (`src/core/assessment.ts` and `src/workflow/assess-job.ts`).
- 5-second browser HTTP polling for inbox refreshes: superseded by SSE revision streaming (`src/app/inbox-stream.ts` and `src/app/live-inbox.tsx`).

## Maintenance Rules

- Every design doc should state its scope, invariants, and update triggers.
- Remove stale docs or mark them deprecated with replacement links instead of letting them drift.
- Link active execution plans to the design docs they depend on.
