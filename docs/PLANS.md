# PLANS.md

This file defines how execution plans are created, updated, completed, and
archived in Job Hunter.

## When A Plan Is Required

Create an execution plan when work:

- spans more than one session
- changes more than one subsystem or layer (`core`, `integrations`, `workflow`, `infra`, `entrypoints`, `app`)
- has non-trivial verification, data-migration, or operational risk
- depends on open design or product decisions that should be logged

## Plan Locations

- `docs/exec-plans/active/`: plans currently driving work (see `docs/exec-plans/active/index.md`)
- `docs/exec-plans/completed/`: finished plans kept for future agent context (see `docs/exec-plans/completed/index.md`)
- `docs/exec-plans/tech-debt-tracker.md`: acknowledged deferred work and follow-ups (`TD-001` through `TD-006`)
- Existing completed plan records at `docs/exec-plans/*.md` (`operational-alerts.md`, `realtime-inbox.md`, `web-redis-health.md`) and `docs/plans/firecrawl-concurrency.md` remain in place as historical references and are indexed in `docs/exec-plans/completed/index.md`.

## Minimum Plan Sections

- objective
- scope and out-of-scope
- verification path
- risks and blockers
- progress log
- open decisions

## Operating Rules

- One active plan should have one clearly owned current step.
- Update the plan as work progresses; do not treat it as static prose.
- If a decision changes implementation direction, record it in the plan's open/resolved decisions and progress log.
- Track deferred follow-ups in `docs/exec-plans/tech-debt-tracker.md` rather than expanding an active plan's scope.
- Move newly finished plans from `docs/exec-plans/active/` to `docs/exec-plans/completed/` so agents can discover prior context.
