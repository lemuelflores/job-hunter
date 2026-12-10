# Review Inbox, Live Stream, and Operational Alerts

## Goal

Provide a fast, browser-safe local workspace where the candidate can filter and
triage assessed job listings, add manual URLs, retry failed stages, receive
sub-second live updates over SSE, and see honest operational health and search
failure alerts.

## Entry Conditions

- Next.js web process is running on loopback (`http://localhost:3000` in Compose or `http://127.0.0.1:3001` via `pnpm dev`).
- Requests originate from a loopback `Host` (`localhost`, `127.0.0.1`, `[::1]`).

## User Flows

### 1. Browsing, Filtering, and Triage (`src/app/review-inbox.tsx`, `src/app/inbox-filters.ts`)

1. Initial load fetches `GET /api/inbox` with the current URL filter parameters (`status`, `q`, `recommendation`, `minScore`). Default `status` is `'active'` (or the selected listing's status when navigating directly to `/<id>`).
2. Left column displays matching listings with company, role title, relative posted/found dates, verdict badge (`Apply`/`Maybe`/`Skip`), score badge, or processing state badge (`waiting`, `failed`, `unavailable`, `not_scheduled`).
3. Selecting a listing renders its full assessment report in the right column—using a two-zone asymmetric brief (`.report__brief-grid`: borderless `Verdict` and non-empty `Hard stops` / `Decision-changing questions` callouts plus unboxed `Strengths` and `Concerns to weigh` lists on the left, paired with a neutral `.report__vitals` sidebar for `Compensation`, `Schedule`, and `Role summary` on the right, omitting empty sections) above the full-width `Eligibility` and `Requirements` tables—and toolbar actions:
   - Status transitions (`Applied` -> `'applied'`, `Hide` -> `'hidden'`, `Reject` -> `'rejected'`, `Stale` -> `'stale'`, `Restore` -> `'active'`, omitting the listing's current status) via `POST /api/inbox/status`. Changing status removes the listing from the left-column list if it no longer matches the active `status` filter while keeping its report open and actionable in the right pane. Clicking another listing then selects that listing, not the first listing in the current view.
   - `View` external listing link.
   - `Retry` button (`POST /api/inbox/retry`) when `processing === 'failed'`.
4. Search and filters change only the left column. The right pane follows the listing ID in the URL path, even when that listing is not in the results or there are no matches. Filter changes update the query string without changing the path. Snapshots requested with `selectedId` include that report even if it is outside the filters; it does not count as an extra match.

### 2. Real-Time SSE Updates (`src/app/inbox-stream.ts`, `src/app/live-inbox.tsx`)

1. The browser opens an EventSource connection to `GET /api/inbox/stream?cursor=<epoch>:<revision>`.
2. A single shared observer per web process polls `inbox_revision_state` every 250ms (plus immediate in-process wakeups on web mutations and 50ms coalescing) and broadcasts `ready`, `reset`, `listing`, `notifications`, and `health` events.
3. The client reconciles incoming listings and mutation responses using per-listing monotonic `revision` guards so stale responses never overwrite newer state.
4. Listings that newly match active filters appear automatically; listings whose updated state no longer matches the active filter are immediately removed from the visible list while preserving scroll and focus.

### 3. Operational Alerts & Notifications (`src/app/operational-alerts.tsx`, `src/app/operational-health.ts`)

1. **Persistent alert banners:** Displayed above the inbox whenever `workers`, `scheduler` (when any discovery source is enabled), `redis` (checked via both heartbeats and the web process's direct bounded probe), or the live SSE connection is unavailable. Banners clear automatically on recovery.
2. **Notification bell & toasts:** Search failures (`search_failed`) and scheduler enqueue failures (`scheduler_enqueue_failed`) appear in the header bell popover with an unread badge. Newly arriving failures while connected also trigger a brief bottom-right toast; historical unread notifications on initial page load do not replay toasts.
3. Opening the bell marks the current notification snapshot read (`POST /api/inbox/notifications` with `action: 'read'`, bounded by max notification `id`). Clicking **Clear all** (`action: 'clear'`) deletes notifications up to the snapshot boundary so concurrently arriving notifications are not lost.
4. A paused assessment gate shows the provider, actionable reason, known reset
   time, and a **Resume** control. Resuming before the reset time explicitly
   tests one queued listing early; the banner reports waiting or probing and
   keeps a failed resume action retryable.
5. An Autom HTTP 402 response displays a persistent payment alert above the inbox.
   It survives reloads and bell read/clear actions. A later successful Autom
   request clears it; transient failures and older in-flight successes do not.
   Search failures remain in the bell. The alert does not schedule extra searches.

## Acceptance Criteria

- No browser response or SSE message ever contains `cv.md`, `candidate-profile.md`, `.auth.json`, or raw `listing_text`.
- Non-loopback `Host` headers receive `403 Host is not allowed`; cross-origin POST requests receive `403 Origin is not allowed`.
- Disconnecting the SSE stream or stopping `workers` / `scheduler` / `redis` surfaces an explicit alert banner while keeping already-loaded listings interactive.
