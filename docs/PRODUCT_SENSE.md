# PRODUCT_SENSE.md

This file captures durable product judgment that agents cannot infer reliably
from code alone.

## Product Core

- **Primary user:** A single technical candidate running Job Hunter locally on their own machine, keeping the browser inbox open throughout the day to review incoming roles.
- **Job to be done:** Automatically discover software engineering job listings across ATS boards and job feeds, extract full descriptions, evaluate fit against the candidate's private `cv.md` and `candidate-profile.md`, and triage the best opportunities in one calm, responsive inbox.
- **Main frustration to remove:** Manually checking dozens of job boards, reading truncated search snippets, clicking dead listings, or trusting opaque AI scores that hallucinate qualifications or ignore hard constraints (location, timezone, compensation, stack).
- **Quality bar for acceptance:** Every assessment must cite verbatim quotes from the full extracted job description alongside concrete evidence from the candidate's CV/profile; inbox state must stay accurate in real time without losing user focus or filter context; background failures must surface honestly without wasting paid search or LLM quota.

## Product Rules

- **Favor user-visible reliability and trust over feature count:** A smaller set of trustworthy signals beats noisy dashboards or speculative automation.
- **Assess full text, never snippets:** Search snippets and feed summaries are often truncated or stale. Never run an LLM assessment until full listing text is saved from an authoritative ATS API, structured JSON-LD, or page scrape.
- **Never mask extraction failures with degraded fallbacks:** If a registered ATS's public API fails, treat it as an extraction failure for that ATS rather than silently falling back to HTML scraping.
- **Protect paid operations:** Google/Autom search runs and LLM assessments cost money or quota. Never automatically retry full paid search runs in the background, and preserve partial discovery pages before reporting a later-page failure.
- **Keep human triage sovereign:** Processing state, model verdict (`Apply` / `Maybe` / `Skip`), and user review status (`active` / `applied` / `hidden` / `rejected` / `stale`) are independent dimensions. User review actions never trigger background re-processing unless the user explicitly clicks Retry or runs `reassess`.
- **Treat ambiguous behavior as a spec gap, not permission to guess:** If a change alters what the user sees, trusts, or pays for, confirm the decision and update the matching spec in `docs/product-specs/`.

## No-Go Patterns

- **Hidden destructive actions:** Never delete saved listings, overwrite completed assessments without explicit `reassess`, or overwrite non-empty listing identity fields (`company`, `title`, `location`, first `source`).
- **Silent failure without user feedback:** Do not swallow worker, scheduler, Redis, SQLite, or search failures when the inbox is open; surface ongoing unavailability via alert banners and discrete search/scheduler failures via the notification bell and toast.
- **False freshness claims:** Never fall back to silent HTTP polling or hide a disconnected SSE stream behind a healthy-looking UI; show a clear live-update warning until the stream reconnects and catches up from SQLite.
- **Leaking private candidate data:** Never include `cv.md`, `candidate-profile.md`, `.auth.json`, API keys, or raw saved `listing_text` in browser responses or SSE payloads.
- **Multi-user or cloud complexity:** Do not introduce logins, tenant isolation, distributed event buses, or separate monitoring dashboards into this local single-user tool.
