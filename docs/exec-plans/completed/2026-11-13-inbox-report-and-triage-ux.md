# Inbox Report Layout and Persistent Selection Across Status Changes

## Objective

Redesign the evaluation report brief in the review inbox (`src/app/review-inbox.tsx`, `src/app/inbox.css`) using the agreed two-zone asymmetric split—placing colored eligibility/fit signals on the left (`Verdict`, plus `Hard stops` and `Decision-changing questions` only when non-empty, followed by unboxed `Strengths` and `Concerns to weigh`) and a neutral `Vitals Sidebar` on the right (`Compensation`, `Schedule`, `Role summary`)—and allow a selected listing's report to remain visible in the right pane after its review status changes so triaging a listing never requires an undo toast or filter-menu round-trip.

## Status and ownership

- Status: completed.
- Current step: All slices (Slices 1–4) implemented and verified.
- Owner: implementing agent.

## Scope and agreed behavior

### Slice 1: Two-Zone Asymmetric Report Brief (`src/app/review-inbox.tsx`, `src/app/inbox.css`)

Replace the 8 stacked `.report__section--brief` bordered pastel boxes inside `.report__body` with a two-zone asymmetric top grid (`minmax(0, 1.45fr) minmax(215px, 0.95fr)`, collapsing to a single column inside narrow containers `@container (max-width: 600px)`) above the full-width `Eligibility` and `Requirements` `<details>` tables:

```text
┌─ LEFT COLUMN: Decision & Fit Stream ────────┐  ┌─ RIGHT COLUMN: Vitals Sidebar ────────┐
│ ┌─ Verdict (tinted by Apply/Maybe/Skip) ──┐ │  │ COMPENSATION                          │
│ │ Strong backend & systems match...       │ │  │ $140,000 – $165,000 USD               │
│ └─────────────────────────────────────────┘ │  │ Compared with profile: Within range   │
│ ┌─ Hard stops (ONLY if non-empty) ────────┐ │  │ ───────────────────────────────────── │
│ │ • Requires US citizenship...            │ │  │ SCHEDULE                              │
│ └─────────────────────────────────────────┘ │  │ Manila time: 9:00 AM – 5:00 PM PHT    │
│ ┌─ Decision-changing questions (if any) ──┐ │  │ ───────────────────────────────────── │
│ │ • Does 4h US Pacific overlap apply...   │ │  │ ROLE SUMMARY                          │
│ └─────────────────────────────────────────┘ │  │ Core platform team building...        │
│ ● Strengths (ONLY if non-empty)             │  │ Company: Acme · Role: Senior Backend  │
│ • 6+ years TypeScript & Node.js services    │  └───────────────────────────────────────┘
│                                             │
│ ● Concerns to weigh (ONLY if non-empty)     │
│ • On-call rotation frequency not in JD      │
└─────────────────────────────────────────────┘
──────────────────────────────────────────────────────────────────────────────────────────
▾ Eligibility · N checks (full-width table)
▾ Requirements · N (full-width table)
```

1. **Colored callout blocks in the left column (borderless to avoid `nested-cards` and `side-tab` anti-patterns):**
   - **`Verdict`:** Always rendered first at the top-left of `.report__body`. Tinted by `report.verdict` (`Apply` -> soft mint `#eaf6f0`, `Maybe` -> soft amber `#fff8e1`, `Skip` -> soft rose `#fdf0f0`).
   - **`Hard stops`:** Rendered **only when `report.hard_stops.length > 0`** (omitted completely when empty; `0px`). Uses soft crimson/rose fill (`#fff3f6`) and `color: var(--danger)` heading, with no outer border or thick side border.
   - **`Decision-changing questions`:** Rendered **only when `report.decision_changing_questions.length > 0`** (omitted completely when empty; `0px`). Uses soft amber fill (`#fffaea`) and `#7c5208` heading, with no outer border or thick side border.
2. **Unboxed bullet lists in the left column:**
   - **`Strengths`** (with emerald status dot `●` `#176b52`) and **`Concerns to weigh`** (with amber status dot `●` `#c87a19`) render as clean typographic bullet lists below the callout blocks so they never stack additional colored boxes when `Hard stops` or `Questions` are present.
   - Omit `Strengths` when `report.strengths.length === 0`; omit `Concerns to weigh` when `report.concerns.length === 0`.
3. **Neutral Vitals Sidebar in the right column:**
   - Uses a single soft paper container (`background: var(--paper); border-radius: 12px`, no outer border) with `1px solid var(--line)` dividers between its three stacked items:
     1. **`Compensation`:** `label(report.compensation.advertised)` and `Compared with profile: {label(report.compensation.vs_profile)}`.
     2. **`Schedule`:** `Manila time: {label(report.schedule_manila)}`.
     3. **`Role summary`:** `report.summary` and `Company: {label(report.company)} · Role: {label(report.role)}` (preserving the missing-identity fallback tested in `test/v2/review.spec.ts`).

### Slice 2: Keep Selected Listing Report Visible Across Status Changes (`src/app/review-inbox.tsx`, `src/app/live-inbox.tsx`, `src/app/review-data.ts`)

1. **Equal-weight status actions, no Undo toast:**
   - Keep `Applied`, `Hide`, `Reject`, and `Stale` at equal visual weight in `.report__toolbar`.
   - Do not add a toast or inline Undo button; changing a listing's status is non-destructive and instantaneous.
2. **Allow viewing a selected listing whose status differs from the active filter:**
   - When the user clicks a status action (`Applied`, `Hide`, `Reject`, `Stale`, or `Restore`) on the currently selected listing, the listing leaves the left-column `.inbox__list` if it no longer matches the active `status` filter, **but remains the active `current` report in the right-hand `.report` pane**.
   - Do not clear `selected` to `null` or auto-advance the URL to the next listing in `filtered` on status change (`src/app/review-inbox.tsx` lines 649–654 and 865–868).
   - Ensure `filteredInbox` (`src/app/review-data.ts`), `LiveInbox` (`src/app/live-inbox.tsx`), and `ReviewInbox` (`src/app/review-inbox.tsx`) can retain and supply the selected listing (`selectedId`) for the right-hand report pane even when `selectedListing.reviewStatus !== filters.status`, without flipping the left-column filter's `defaultStatus` away from `active` when `status` was not explicitly set in the query string.
   - In `.report__toolbar`, allow switching the selected listing's status directly (or restoring it to `active`) while it remains open in the right pane.

### Slice 3: Supporting UI Polish (`src/app/review-inbox.tsx`, `src/app/inbox.css`)

1. Map `explicit_gap` in `assessmentColors` (`src/app/review-inbox.tsx:170`) to `'bad'` instead of `'neutral'` so explicit skill gaps are visually distinct from neutral states.
2. Add `text-decoration: none` to `.button` (`src/app/inbox.css`) so `<a className="button button--primary">View</a>` renders without a browser link underline.
3. Distinguish empty-state copy in `.inbox__list` between an empty status bucket (`"No listings in this view."` / `"No active listings yet."`) and a zero-match filter state (`"No listings match your search."`) per `docs/FRONTEND.md`.

### Slice 4 (Follow-Up): Consolidated Evaluation Summary Pill Below Title & Verdict Heading (`src/app/review-inbox.tsx`, `src/app/inbox.css`, `test/web-next.browser.mjs`)

Replace the 4 separate badges in `.report__labels` with the single consolidated summary pill directly below the title in `.report__header`, and include the verdict and score in the `Verdict` callout heading:

```text
Acme Cloud · Remote (APAC)
Senior Backend Engineer (TypeScript / Go)                Source: google · Posted: 2d ago · Found: 2d ago
( Apply · Score 4 · High confidence )
──────────────────────────────────────────────────────────────────────────────────────────
[ View ]  [ Applied ]  [ Hide ]  [ Reject ]  [ Stale ]
──────────────────────────────────────────────────────────────────────────────────────────
┌─ VERDICT — APPLY (4/5) ─────────────────────┐  ┌─ COMPENSATION ────────────────────────┐
```

1. **Render a single consolidated `.badge` pill inside `.report__labels` below `.report__title` (`src/app/review-inbox.tsx`, `src/app/inbox.css`):**
   - When `report` is present: render `<span className={`badge badge--${report.verdict.toLowerCase()}`}>{`${report.verdict} · Score ${report.score} · ${report.confidence[0].toUpperCase()}${report.confidence.slice(1)} confidence`}</span>` (e.g., `Apply · Score 4 · High confidence`, `Maybe · Score 3.5 · Medium confidence`, `Skip · Score 2 · High confidence`).
   - When `report` is absent (`waiting`, `failed`, `unavailable`, `not_scheduled`): render `<span className={`badge badge--${processingColors[listing.processing]}`}>{processingLabels[listing.processing]}</span>`.
2. **Include verdict and score in the `Verdict` callout heading (`src/app/review-inbox.tsx`):**
   - Render the `Verdict` callout title as `Verdict — ${report.verdict} (${report.score}/5)` matching the Proposal 2 visual.
3. **Update browser assertions (`test/web-next.browser.mjs`):**
   - Update the `Verdict` heading assertion to `Verdict — Skip (2/5)` and assert that `.report__labels .badge` displays `Skip · Score 2 · High confidence` with class `badge--skip`.

## Out of scope

- Promoting `Review status` (`Active`, `Applied`, `Hidden`, `Rejected`, `Stale`) out of the filter popover into top-level workspace navigation tabs.
- Adding an Undo toast or inline Undo pill.
- Differentiating visual button weight among `Applied`, `Hide`, `Reject`, and `Stale`.
- Adding keyboard navigation shortcuts (`j`/`k`, `a`/`h`/`r`/`s`).
- Any changes to backend discovery, crawl extraction, LLM prompts/schemas, SQLite schema, or BullMQ workers.

## Verification path

1. **Static & type checks:** `pnpm typecheck && pnpm check && pnpm test`.
2. **Mechanical design detector:** Run `/home/finn/.config/opencode/skills/impeccable/scripts/impeccable detect --json src/app/review-inbox.tsx` and verify `0` findings (`0` `nested-cards`, `0` `side-tab`).
3. **Browser & E2E verification (`pnpm test:browser`):**
   - Update CSS/class assertions in `test/web-next.browser.mjs` (lines 305–334) to match the new two-zone asymmetric brief and omission of empty sections (`strengths`, `concerns`, `decision_changing_questions` in the default fixture are `[]` and should be asserted as absent when empty and visible when populated).
   - Update status-transition URL/selection assertions in `test/v2/review.spec.ts` and `test/web-next.browser.mjs` (lines 357–375) to verify that clicking `Hide` / `Applied` / `Reject` / `Stale` removes the listing from the active left-column list while keeping its report open and actionable in the right pane.

## Risks and blockers

- **Implicit `defaultStatus` coupling with `selectedId`:** Currently, both `filteredInbox` (`src/app/review-data.ts:106-110`) and `ReviewInbox` (`src/app/review-inbox.tsx:609-612`) compute `defaultStatus = selectedListing?.reviewStatus ?? 'active'` when `?status=` is absent from the URL. If a user is on `/1` (with no `?status=active` in the URL) and marks listing `1` as `hidden`, keeping `/1` selected would cause `defaultStatus` to become `'hidden'` unless `status` is either pinned in the URL or `defaultStatus` only adopts a non-active listing's status on initial direct navigation rather than in-place status mutations.
- **Snapshot & SSE retention of the selected listing:** When `state.listings` only holds listings matching `filters.status`, `LiveInbox` (`upsertOrDiscardListing` and `buildSnapshotListings`) removes a listing from `state.listings` as soon as it stops matching `filters`. To keep the selected report visible after its status changes, either retain the selected listing (by `selectedId`) alongside `state.listings` or pass `selectedListing` explicitly from `latestListingsRef` / `GET /api/inbox?selectedId=<id>`.

## Open decisions

- **How `defaultStatus` behaves on direct `/<id>` load vs. in-place status mutation (resolved in principle, confirm exact mechanics during Slice 2):**
  - When a user clicks `Applied`, `Hide`, `Reject`, or `Stale` while viewing the `active` list, the left-column list must stay on `active` (removing the mutated item from the list) while the right-hand report stays on `/<id>`.
  - Direct navigation/reload to `/<id>?status=active` keeps the list on `active` and shows listing `<id>` in the right pane even if `<id>` is `rejected`/`hidden`.
- **Toolbar buttons when viewing a non-active listing in the right pane (resolved):**
  - Show `Restore` plus the remaining status buttons (`Applied`, `Hide`, `Reject`, `Stale`, excluding the listing's current `reviewStatus`) so switching directly from e.g. `Rejected` to `Hidden` is a single click without restoring first.

## Progress log

- 2026-11-13: Completed `/impeccable critique` of `src/app/review-inbox.tsx` (persisted at `.impeccable/critique/2026-11-13T04-54-29Z__src-app-review-inbox-tsx.md`) and iterated on visual prototypes with the user across four rounds (`/tmp/opencode/report-brief-preview.png`, `/tmp/opencode/report-alternatives-preview.png`, `/tmp/opencode/report-synthesis-preview.png`, `/tmp/opencode/proposal-2-states-preview.png`).
- 2026-11-13: User selected Proposal 2 (two-zone asymmetric split: colored `Verdict` / `Hard stops` / `Decision-changing questions` callouts + unboxed `Strengths` / `Concerns` on the left; neutral `Vitals Sidebar` with `Compensation`, `Schedule`, and `Role summary` on the right; empty sections omitted completely) and decided to replace the Undo toast concept with keeping the selected listing report visible across status changes. Created this execution plan for the next session without modifying application code.
- 2026-11-13: User confirmed showing `Restore` plus the remaining status actions (`Applied`, `Hide`, `Reject`, `Stale`, excluding the listing's current status) in `.report__toolbar` when a non-active listing is open in the right pane. Implemented Slices 1, 2, and 3 across `src/app/review-inbox.tsx`, `src/app/inbox.css`, `src/app/live-inbox.tsx`, and `src/app/review-data.ts`, updated unit and browser tests (`test/review-data.test.mjs`, `test/v2/fixture.tsx`, `test/v2/review.spec.ts`, `test/web-next.browser.mjs`), and verified `pnpm typecheck`, `pnpm check`, `impeccable detect --json src/app/review-inbox.tsx` (`0` findings), `pnpm test` (511 passed), and `pnpm test:browser` (40 Playwright + 21 production Next.js browser tests passed).
- 2026-11-13: Re-opened plan in `docs/exec-plans/active/` with Slice 4 to capture the single consolidated evaluation summary pill in `.report__toolbar` (`{verdict} · Score {score} · {Confidence} confidence`, replacing the 4 separate `.report__labels` badges in `.report__header`) and the `Verdict — {verdict} ({score}/5)` callout heading from the Proposal 2 visual.
- 2026-11-13: Implemented Slice 4 in `src/app/review-inbox.tsx`, `src/app/inbox.css`, and `test/web-next.browser.mjs`, and removed the `max-width: 900px` cap on `.report__body > *` so the two-zone brief and tables use the full available width of the scrollable `.report__body` pane. Verified `pnpm typecheck`, `pnpm check`, `impeccable detect --json src/app/review-inbox.tsx` (`0` findings), `pnpm test` (511 passed), and `pnpm test:browser` (40 Playwright + 21 production Next.js browser tests passed).
