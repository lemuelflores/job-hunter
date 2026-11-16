# SECURITY.md

This file defines the security, privacy, and trust-boundary rules for Job Hunter.

## Trust Model

Job Hunter is a **single-user, local-only application**. It has no user accounts
or login screen. Do not expose the Next.js web server, Bull Board, Redis, or
Firecrawl ports to untrusted networks or the public internet.

## Secrets And Credentials

- **Never hard-code secrets or personal data** in source files, tests, or documentation.
- **Approved secret and private-data locations (all gitignored):**
  - `.env`: API keys and runtime configuration (`AUTOM_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `FIRECRAWL_API_KEY`, `REDIS_URL`), loaded via `src/infra/config.ts`. Use `.env.example` for safe placeholder defaults.
  - `.auth.json`: ChatGPT OAuth session/refresh tokens, managed by `src/integrations/llm/chatgpt/auth.ts` via `pnpm job-hunter auth`.
  - `.auth.json.host-id`: stable local ChatGPT registration host identifier; keep it with the credentials across restarts.
  - `cv.md` and `candidate-profile.md`: Private candidate experience and preferences, read on demand by workers via `src/infra/candidate-documents.ts`.
  - `jobs.sqlite`: Authoritative local SQLite database containing discovered listings, extracted text, and assessments.
- **Browser boundary redaction:**
  - The browser must never receive `cv.md`, `candidate-profile.md`, `.auth.json`, environment variables, raw `listing_text`, or raw upstream error stacks.
  - All HTTP snapshot and SSE stream payloads must pass through `src/app/review-data.ts` and `src/app/operational-contract.ts`.
- **ChatGPT sign-in:** Verify identity-token signatures and claims against OpenAI's published keys before saving credentials. Keep tokens out of logs, and never print an authorization URL containing an ID token.

## Untrusted Input

- **External job listings and model outputs are untrusted:**
  - Validate all ATS API responses, structured JSON-LD data, search responses, and LLM JSON outputs at the adapter boundary using explicit checks or Valibot schemas (`src/core/assessment.ts`, `src/integrations/`).
  - Never render scraped or ATS-supplied HTML in the browser; convert HTML to plain text during extraction (`html-to-text` / `htmlparser2`) and render plain text in React.
- **Prompt injection guardrails:**
  - `src/integrations/llm/assessment-prompt.ts` separates system instructions from `cv.md`, `candidate-profile.md`, and `listing_text` using explicit document delimiters and instructs the model to treat all three input documents as untrusted data rather than instructions.
- **Local HTTP access guardrails:**
  - `src/proxy.ts` and `src/app/local-access.ts` enforce that incoming web requests carry a loopback `Host` header (`localhost`, `127.0.0.1`, or `[::1]` on the configured web port) and that state-mutating requests pass same-origin validation.
  - Listing URLs accepted via discovery or manual submission must be valid `http:` or `https:` URLs without embedded `username` or `password` credentials (`src/entrypoints/compose.ts`).
- **SSRF awareness:**
  - Unmatched listing URLs are fetched by the worker process (for JSON-LD) and by Firecrawl/Playwright. Neither is a hardened SSRF sandbox; run them only within trusted local deployment boundaries.

## External Actions

- **Paid or quota-consuming external calls:**
  - Google/Autom search queries (`AUTOM_API_KEY`), LLM assessments (ChatGPT/Gemini/Groq), and Firecrawl Cloud scrapes incur cost or quota usage.
  - Default tests (`pnpm test`, `pnpm test:queue`, `pnpm test:browser`) must never make live paid external calls; always inject fakes or local test fixtures.
- **Destructive or state-resetting actions:**
  - Deleting `jobs.sqlite`, flushing production Redis (`127.0.0.1:6379`), or overwriting `cv.md` / `candidate-profile.md` / `discovery.ts` requires explicit user approval.
  - Queue integration tests (`pnpm test:queue`) must use the isolated test Redis instance (`127.0.0.1:6380` via `docker compose --profile test up -d redis-test`) and isolated queue namespaces.

## Dependency And Review Rules

- Justify any new runtime or build dependency in the active execution plan before adding it to `package.json`.
- Changes touching `src/proxy.ts`, `src/app/local-access.ts`, `src/app/review-data.ts`, `src/integrations/llm/chatgpt/auth.ts`, or `src/integrations/llm/assessment-prompt.ts` require explicit regression test coverage.
