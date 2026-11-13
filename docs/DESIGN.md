# DESIGN.md

This file is the design entrypoint for Job Hunter. Keep it brief and use it to
route into the more detailed files under `docs/design-docs/`.

## Purpose

Record durable product and system design decisions that should survive beyond a
single chat, sprint, or reviewer memory.

## Read This When

- you need the current design philosophy and architectural trade-offs
- you are about to introduce a new cross-cutting pattern or state transition
- you need to know which design decisions are settled versus still open

## Canonical Design Docs

- `docs/design-docs/index.md`: index of accepted, proposed, and deprecated design docs
- `docs/design-docs/core-beliefs.md`: project-wide agent-first beliefs and architectural tenets

## Design Rules

- Keep design docs small, concrete, and current.
- Prefer one doc per major decision area.
- Link design docs from execution plans (`docs/exec-plans/`) and product specs (`docs/product-specs/`) when a change depends on them.
- Do not copy ephemeral chat context into code comments; record durable rationale in `ARCHITECTURE.md` or `docs/design-docs/`.
- If a design rule becomes operationally critical, promote it into an automated test/check or update `ARCHITECTURE.md`.
