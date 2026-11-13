# AGENTS.md

This repository is optimized for long-running coding-agent work. Keep this file
short. Use it as the routing layer into the system-of-record docs, not as a
giant instruction dump.

## Startup Workflow

Before changing code:

1. Confirm the repo root with `pwd`.
2. Read `ARCHITECTURE.md` for the current system map, layer boundaries, and state invariants.
3. Read `docs/QUALITY_SCORE.md` to see which domains or layers are weakest.
4. Read `docs/PLANS.md`, then open the active plan you are working from (or create one if required).
5. Read `docs/PRODUCT_SENSE.md` and the relevant product spec in `docs/product-specs/`.
6. Run the standard baseline verification path: `pnpm typecheck && pnpm check && pnpm test`.
7. If baseline verification is failing, repair the baseline before adding scope.

## Routing Map

- `ARCHITECTURE.md`: domain map, layer model, hard dependency rules, and state invariants
- `docs/PRODUCT_SENSE.md`: primary user, core value proposition, and no-go product patterns
- `docs/DESIGN.md` and `docs/design-docs/index.md`: durable design decisions and core beliefs
- `docs/product-specs/index.md`: current user-facing behaviors and acceptance criteria
- `docs/PLANS.md`: execution-plan lifecycle, locations, and operating rules
- `docs/QUALITY_SCORE.md`: product-domain and architectural-layer health grades
- `docs/RELIABILITY.md`: runtime commands, health/heartbeat signals, and golden journeys
- `docs/SECURITY.md`: private candidate documents, credentials, untrusted inputs, and loopback rules
- `docs/FRONTEND.md`: Next.js review inbox UI constraints, tokens, states, and browser checks
- `docs/generated/db-schema.md`: derived SQLite schema reference (`jobs.sqlite`)
- `docs/references/`: compact LLM-friendly references for UI tokens, runtime packaging, and toolchain

## Working Contract

- Work from one bounded plan or feature slice at a time.
- Do not mark work done from code inspection alone; runnable verification evidence is required.
- When changing queue delivery, worker recovery, or stale-check scheduling, also run `pnpm test:queue`.
- When changing the Next.js UI, route handlers, or SSE live updates, also run `pnpm test:browser`.
- If you change behavior, update the matching product spec, plan, or architecture/reliability docs in the same session.
- If you see repeated review feedback, promote it into a mechanical rule, check, or test instead of re-explaining it in chat.
- Keep generated material in `docs/generated/` and compact reference extracts in `docs/references/`.
- Prefer adding small, current docs over growing this file.

## Definition Of Done

A change is done only when all of the following are true:

- target behavior is implemented within the allowed layer boundaries
- required verification (`pnpm typecheck`, `pnpm check`, `pnpm test`, plus `pnpm test:queue` / `pnpm test:browser` when applicable) actually ran and passed
- evidence is recorded in the relevant execution plan or quality document
- affected docs remain current
- the repository can restart cleanly from the standard startup path

## End Of Session

Before ending a session:

1. Update the active execution plan in `docs/exec-plans/active/`.
2. Update `docs/QUALITY_SCORE.md` if any domain or layer meaningfully changed.
3. Record newly discovered deferred work in `docs/exec-plans/tech-debt-tracker.md`.
4. Move finished plans to `docs/exec-plans/completed/` when appropriate.
5. Leave the repo in a restartable state with a clear next action.
