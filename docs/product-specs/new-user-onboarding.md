# New User Onboarding

## Goal

Take a technical candidate from a fresh clone of Job Hunter to a running local
stack with authenticated LLM access, configured search sources, private candidate
documents, and their first discovered listings appearing live in the browser
inbox.

## Entry Conditions

- Local machine with Git, Node.js `>=22.18.0`, `pnpm`, and Docker with Compose installed.
- Access to a ChatGPT account (default `MODEL_PROVIDER=chatgpt`) or a Gemini/Groq API key.
- Optional Autom API key (`AUTOM_API_KEY`) if Google ATS search is enabled in `discovery.ts`.

## User Flow

1. Install dependencies and initialize `.env`:
   ```sh
   pnpm install
   cp .env.example .env
   ```
2. Configure search sources and queries in `discovery.ts` (enabling/disabling `google` and `freehire` as desired) and set any required API keys (`AUTOM_API_KEY`, or `GEMINI_API_KEY` / `GROQ_API_KEY` if not using `chatgpt`) in `.env`.
3. Create `cv.md` and `candidate-profile.md` in the repository root with the candidate's experience, hard constraints, timezone, compensation expectations, and preferences.
4. Authenticate the default ChatGPT provider (writes `.auth.json`):
   ```sh
   pnpm job-hunter auth
   ```
5. Start the local application stack (`web`, `workers`, `scheduler`, `redis`, `firecrawl`, `playwright`):
   ```sh
   docker compose up -d
   ```
6. Trigger an immediate discovery run (for example, `pnpm job-hunter fetch freehire`) and open `<http://localhost:3000>` in a browser.

## Acceptance Criteria

- `pnpm job-hunter auth` completes OAuth sign-in and persists credentials in `.auth.json` without printing tokens to stdout.
- `docker compose up -d` starts `web` (bound to `127.0.0.1:3000`), `workers`, `scheduler`, and `redis`, and `workers` / `scheduler` begin recording `operational_heartbeats` in `jobs.sqlite`.
- Queuing a discovery task (`pnpm job-hunter fetch freehire` or `pnpm job-hunter fetch google`) returns a queued task ID JSON payload and dispatches work through `crawl` and `assessment`.
- Opening `<http://localhost:3000>` renders the review inbox with no operational alert banners once `workers`, `scheduler`, and `redis` are ready, and streams newly discovered and assessed listings live over SSE.

## Failure States

- **Missing `cv.md` or `candidate-profile.md`:** Assessment worker fails the `assessment` stage with a clear error (`loadCandidateDocuments` in `src/infra/candidate-documents.ts`); the listing remains saved in SQLite with `processing: 'failed'` and can be retried from the inbox UI or CLI once the files exist.
- **Disabled discovery source:** Running `pnpm job-hunter fetch google` or `freehire` when that source is disabled in `discovery.ts` exits non-zero with `<source> discovery is disabled in discovery.ts`.
- **Unavailable workers, scheduler, or Redis:** The inbox remains accessible at `<http://localhost:3000>` and displays a persistent top operational alert banner identifying the unavailable service until it recovers.
