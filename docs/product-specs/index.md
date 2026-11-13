# Product Specs Index

Use this folder for current user-facing behavior specifications and acceptance
criteria in Job Hunter.

## Active Specs

- `new-user-onboarding.md`: first-run environment setup, candidate documents, LLM auth, and initial discovery run
- `discovery-and-extraction.md`: scheduled and CLI discovery (`google` / `freehire`), manual URL submission, extraction priority (`ATS API -> JSON-LD -> Firecrawl`), and daily stale-check sweeps
- `holistic-assessment.md`: single-stage LLM evaluation against `cv.md` and `candidate-profile.md`, structured `AssessmentSchema` output, fill-only identity rules, reassessment, and historical backfill
- `review-inbox-and-alerts.md`: two-pane Next.js review inbox, URL-synced filters, status triage, explicit stage retry, SSE live stream reconciliation, operational health alerts, and notification bell/toasts

## Rules

- Specs describe user-visible behavior, invariants, and acceptance criteria.
- If implementation diverges from a spec, update one of them in the same session.
- Keep this index current so a fresh agent can discover product scope quickly.
