# Holistic Assessment

## Goal

Evaluate each crawled job listing against the candidate's `cv.md` and
`candidate-profile.md` in a single, quote-backed LLM assessment pass, producing
a structured report that supports fast, high-confidence triage.

## Entry Conditions

- Listing has `crawl` stage `'complete'` with non-empty `listing_text` in `jobs.sqlite`.
- `assessment` stage is `'pending'`.
- Private `cv.md` and `candidate-profile.md` exist in the repository root.
- Configured `MODEL_PROVIDER` (`chatgpt`, `gemini`, or `groq`) has valid credentials.
- For `chatgpt`, the user has authorized ChatGPT plan use and `MODEL_NAME` is
  available to that account. The provider uses OpenAI's public Responses API;
  legacy Codex credentials require a fresh sign-in.

## User & System Flows

### 1. Standard Assessment (`src/workflow/assess-job.ts`, `src/integrations/llm/`)

1. The assessment worker checks `store.needsStage(id, 'assessment')` and verifies that `crawl` is `'complete'` and `listing_text` is present.
2. Worker reloads `cv.md` and `candidate-profile.md` from disk (`src/infra/candidate-documents.ts`) before each assessment so edits take effect immediately without restarting workers.
3. The prompt builder (`src/integrations/llm/assessment-prompt.ts`) packages instructions separately from the three untrusted input documents (`cv.md`, `candidate-profile.md`, `listing_text`).
4. The LLM response is parsed and validated against `AssessmentSchema` (`src/core/assessment.ts`), requiring:
   - `verdict`: `'Apply' | 'Maybe' | 'Skip'` and `verdict_reason`
   - `score`: `1.0` to `5.0` in `0.1` increments
   - `summary`, `company`, `location`, `role`, `schedule_manila`
   - `hard_stops`, `strengths`, `concerns`, `confidence` (`'high' | 'medium' | 'low'`), and up to 3 `decision_changing_questions`
   - `eligibility` rows (`item`, `jd_quote`, `candidate_fact`, `result`)
   - `requirements` rows (`requirement`, `priority`, `jd_quote`, `candidate_evidence`, `status`)
   - `compensation` (`advertised`, `vs_profile`)
5. `store.saveAssessment` atomically stores the report in `job_assessments`, fills any blank `company`, `title`, or `location` fields on `jobs`, marks `assessment` `'complete'`, and advances the listing's inbox revision.

### 2. Reassessment & Historical Backfill

- **Explicit Reassessment (`pnpm job-hunter reassess <id>`):** Resets `assessment` to `'pending'` for a listing with saved `listing_text` and queues a fresh LLM evaluation, replacing the previous `job_assessments` report on completion while preserving non-empty listing identity fields.
- **Historical Assessment Backfill (`pnpm job-hunter backfill --limit <n> | --id <id> [--preview]`):** Selects active listings with completed `crawl` and saved `listing_text` that lack an `assessment` stage/report, ordered by freshness (`COALESCE(posted_at, first_seen)`).
- **Identity Backfill (`pnpm job-hunter backfill-identity [--preview]`):** Fills blank `company` and `title` fields on `jobs` from already-saved `job_assessments` without scheduling any queue or LLM work.

## Acceptance Criteria

- Assessments never run on search snippets or truncated feed descriptions; missing `listing_text` fails the stage before calling the LLM.
- Malformed JSON or responses violating `AssessmentSchema` fail validation and use bounded BullMQ retries (up to 3 attempts) before marking `assessment` `'failed'`.
- Saving an assessment fills blank `company`, `title`, and `location` on `jobs` without overwriting existing non-empty values.

## Failure States

- **Exhausted LLM retries (`failed`):** Listing displays `processing: 'failed'` and the error message in the inbox; the user can click **Retry** in the UI or run `pnpm job-hunter retry --stage assessment --id <id>`.
- **Blocked by terminal crawl (`blocked`):** When `crawl` is `'terminal'`, `assessment` transitions to `'blocked'` (`processing: 'unavailable'`) and no LLM call is made.
- **Provider limit or authentication failure:** The assessment worker pauses or
  temporarily cools down its queue without consuming a listing's delivery
  attempts. A paused gate can be tested using `pnpm job-hunter resume` or the
  inbox banner. Manual recovery tests one listing, even before a displayed
  provider reset time; a failed test leaves the gate paused.
