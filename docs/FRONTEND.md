# FRONTEND.md

This file defines stable frontend expectations for Job Hunter's Next.js review
inbox so agents do not invent UI patterns unpredictably.

## UI Principles

- **Designed for an all-day desktop inbox:** The primary interface (`src/app/review-inbox.tsx`, `src/app/live-inbox.tsx`) is a two-column master-detail workspace (`400px` listing list on the left, scrollable assessment report on the right, collapsing cleanly below `1000px` and `760px`).
- **Optimize for scannability and calm clarity:** Use the established warm paper-and-ink palette (`src/app/inbox.css`) and clear semantic badges (`Apply`, `Maybe`, `Skip`, score, processing state) so the candidate can triage roles in seconds.
- **Preserve user context across live updates:** SSE updates and status/retry mutations must never reset the user's active search query, filter selections, selected listing, scroll position, or keyboard focus. Search and filters constrain the left column only; the right pane stays on the listing selected by the URL path.
- **Accessibility is part of normal verification:** Semantic landmarks, `aria-current` / `aria-pressed` selection states, `role="status"` / `role="alert"` regions, keyboard navigation, and visible `:focus-visible` outlines are mandatory.

## Guardrails

- **Design tokens and styling (`src/app/inbox.css`):**
  - Use the existing CSS custom properties (`--ink`, `--muted`, `--line`, `--paper`, `--card`, `--accent`, `--accent-soft`, `--danger`) and BEM-style component classes (`.review`, `.inbox`, `.report-row`, `.report`, `.badge`, `.button`, `.filters__panel`, `.add-dialog`, `.operational-alert`, `.notifications`, `.notification-toast`). Do not introduce Tailwind or a second CSS framework.
  - Reference `docs/references/design-system-reference-llms.txt` for token values and component patterns.
- **Component primitives:**
  - Use `@radix-ui/react-dialog` for the manual URL submission modal (`src/app/add-listing-dialog.tsx`) and `@radix-ui/react-popover` for the filter panel (`src/app/review-inbox.tsx`) and notifications dropdown (`src/app/operational-alerts.tsx`).
- **Required user-facing states:**
  - **Screen load states (`ReviewLoadState`):** `loading` (`role="status"`), `error` (`role="alert"` with "Try again" action), and `ready`.
  - **Empty states:** Distinct copy when a status bucket has zero listings vs. when active search/recommendation/score filters match zero listings in a non-empty bucket.
  - **Listing processing states (`ReviewListing['processing']`):** `waiting`, `complete`, `failed` (with error message and Retry button), `unavailable` (terminal crawl failure), and `not_scheduled`.
- **Operational & stream states (`src/app/operational-alerts.tsx`):** Persistent top alert banners for unavailable `workers`, `scheduler`, `redis`, a disconnected live SSE stream, or an Autom payment requirement; header notification bell with unread indicator, snapshot-bounded "Clear all", and bottom-right toast for newly arriving failures (never replaying backlog toasts on initial load).
- **URL-synchronized filters (`src/app/inbox-filters.ts`):**
  - Filter state (`status`, `q`, `rec`, `score`) lives in URL search parameters and is parsed identically on server (`filteredInbox`) and client (`matchesInboxFilters`).

## Verification Expectations

- Run `pnpm typecheck`, `pnpm check`, and unit/contract tests (`test/inbox-api.test.mjs`, `test/inbox-stream.test.mjs`, `test/review-data.test.mjs`) for any `src/app/` change.
- Run `pnpm test:browser` (which runs `pnpm build`, Playwright component/inbox tests in `test/v2/review.spec.ts`, and full Next.js browser integration tests in `test/web-next.browser.mjs`) whenever UI components, styles, client reconciliation, or route handlers change.
- Verify that animations respect `@media (prefers-reduced-motion: no-preference)` and that focus returns cleanly after closing dialogs or popovers.
