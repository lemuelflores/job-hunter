# Discovery, Extraction, and Stale-Check Sweeps

## Goal

Continuously discover relevant job URLs from configured search sources and manual
submissions, extract full canonical job descriptions without degrading quality,
and automatically mark expired listings as `stale`.

## Entry Conditions

- `discovery.ts` defines `google` and `freehire` search configurations.
- `jobs.sqlite` and Redis queues are reachable by `workers` (and `scheduler` for cron runs).

## User & System Flows

### 1. Scheduled and CLI Discovery (`src/integrations/search/`, `src/workflow/discover.ts`)

1. `scheduler` (using `GOOGLE_CRON` and `FREEHIRE_CRON` in UTC) or `pnpm job-hunter fetch <google|freehire>` enqueues discovery tasks per target (`freehire` on the `freehire` queue, or each registered ATS selector in `GOOGLE_ATS` as a deduplicated job on the shared `google` queue bounded at concurrency 5).
2. Search adapters query Autom (`google.ts`) or Freehire (`freehire.ts`), normalize and validate URLs against `ATS_DEFINITIONS` (`src/entrypoints/compose.ts`), and reject non-HTTP(S) URLs or URLs containing credentials.
3. `saveDiscoveries` persists new listings in `jobs` with `crawl` and `assessment` stages set to `'pending'` and enqueues `'crawl'`.
4. Existing URLs are deduplicated: rediscovery updates `last_seen` and fills only blank identity fields without resetting saved text, completed stages, failed/terminal stages, or user review status.
5. If a multi-page search fails after earlier pages succeed, earlier pages are committed and dispatched for crawling before throwing `DiscoveryPartialFailure` and recording a `search_failed` notification with `partial: true`.
6. Autom HTTP 402 sets the shared persistent payment alert. A subsequent successful
   request clears it; other errors do not. In-flight requests started before a
   payment failure cannot clear that failure.

### 2. Manual URL Submission (`src/workflow/add-manual-listing.ts`)

1. The user submits a URL via the inbox "Add listing" dialog or `pnpm job-hunter add <url>`.
2. The URL is validated (`http:`/`https:`, no credentials) and normalized if it matches a registered ATS.
3. If the URL is new, it is saved with `source = 'user'` and `status = 'active'`, and `'crawl'` is enqueued. If it already exists, any missing stages are enqueued without overwriting existing state.

### 3. Crawl & Extraction (`src/workflow/crawl.ts`, `src/integrations/ats/`, `structured-data.ts`, `firecrawl.ts`)

1. For URLs matching a registered ATS with a native extractor (`arc`, `ashby`, `bamboohr`, `breezyhr`, `freshteam`, `gem`, `greenhouse`, `himalayas`, `lever`, `pinpointhq`, `polymer`, `rippling`, `smartrecruiters`, `workable`), `extractListing` calls the ATS's public API directly. Arc derives its job key from the detail URL and validates the API response's key before saving the description and metadata. Arc HTTP 409 responses remain inconclusive for stale checks. Native ATS API failures **never** fall back to HTML scraping.
   Ashby matches the requested posting UUID on the same board, ignoring differences in board-name casing returned by the API without changing stored URLs.
2. For unmatched URLs, `extractListing` fetches the page HTML to extract JSON-LD `JobPosting` structured data (`src/integrations/structured-data.ts`). If structured data is absent or fails, it falls back to Firecrawl (`src/integrations/firecrawl.ts`), bounded by `FIRECRAWL_CONCURRENCY` per process.
3. On success, `store.saveCrawl` atomically saves `listing_text`, fills blank `company`/`title`/`location`/`posted_at` fields, marks `crawl` `'complete'`, and enqueues `'assessment'`.

### 4. Stale-Check Sweeps (`src/workflow/stale-check.ts`, `src/infra/sqlite.ts`)

1. The stale-check worker sweeps `'active'` listings once per 24 hours, paced at one check every 5 seconds with per-provider exponential backoff (`stale_provider_backoff`) on rate limits.
2. When an extractor returns HTTP `404` or `410`, the listing transitions from `'active'` to `'stale'` only if its `job_status_versions` version matches the claim fence.

## Acceptance Criteria

- Rediscovering an existing URL never overwrites non-empty `company`, `title`, `location`, first `source`, `listing_text`, saved assessments, or user review status.
- Non-retryable `PageError` responses (such as `404`/`410`) during initial crawl mark `crawl` as `'terminal'`, `assessment` as `'blocked'`, and `processing` as `'unavailable'`.
- Transient crawl errors retry up to 3 attempts with exponential backoff before marking `crawl` `'failed'`.
- Late stale-check results cannot overwrite a user status change (`applied`, `hidden`, `rejected`) made after the stale check was claimed.
