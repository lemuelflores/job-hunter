# LLM Assessment Rate-Limit Cooldown and Auth/Quota Pause Gate (`TD-002`)

## Objective

Prevent sustained LLM HTTP `429` rate-limit windows, quota/billing exhaustion, and HTTP `401`/`403` authentication or permission failures from burning retry attempts and marking the waiting `assessment` queue `'failed'` (`TD-002`). Introduce a three-state assessment gate (`running | cooling_down | paused`) persisted in SQLite and coordinated with BullMQ's public queue API (`queue.pause()`, `queue.resume()`, `queue.rateLimit(waitMs)`, and `Worker.RateLimitError()`), a single provider-aware `classify_429` function, structured transition logging, and manual resume via both the Web Inbox alert banner and the CLI.

## Status and ownership

- Status: completed 2026-11-16.
- Outcome: persisted provider-aware gate, fenced recovery, CLI and inbox
  controls, and verification described below. Live ChatGPT sign-in and token
  refresh remain in the separate provider migration plan.
- Owner: implementing agent.

## Context and provider findings

Some ChatGPT rows below describe the retired Codex backend and remain useful
only as compatibility fixtures. The current public plan flow documents
`subscription_sharing_usage_limit_exceeded` and
`subscription_sharing_usage_unavailable`; direct-admission 401/403 can also
indicate permission or policy restrictions, not just expired credentials.
See [OpenAI's plan error guidance](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).

### Problem (`TD-002`)

1. All three LLM adapters (`src/integrations/llm/{chatgpt,gemini,groq}/request.ts`) throw `RateLimitError` on HTTP `429` and `AuthenticationError` on HTTP `401`/`403`, discarding `Retry-After` headers and structured error bodies.
2. `ReviewQueues.startWorker` (`src/infra/bullmq.ts`) treats every thrown error identically: it calls `store.failStage(...)` and rethrows to BullMQ, incrementing `task.attemptsMade` (`attempts: 3`, 60s exponential backoff).
3. During an OAuth expiry, invalid API key, depleted credit balance, ChatGPT subscription usage window, or rate-limit window, the `concurrency: 1` assessment worker pulls waiting jobs one after another and marks the backlog `'failed'` (observed in `jobs.sqlite` where 9 assessments failed with `ChatGPT HTTP 429; quota/rate limit reached`).

### Confirmed Provider Error & Rate-Limit Signals

Rules use only what official documentation and authoritative client/proto definitions confirm. Unconfirmed or ambiguous 429 shapes return `'UNKNOWN'` (handled as `'TRANSIENT'`). When signals conflict within a 429 response, `'HARD_LIMIT'` takes precedence over `'TRANSIENT'`. Any server reset/retry timestamp (`Retry-After`, `RetryInfo.retryDelay`, `error.resets_at`, `x-ratelimit-reset-*`) is extracted on **both** `'HARD_LIMIT'` and `'TRANSIENT'`/`'UNKNOWN'` 429 responses without shortening or clamping the stored timestamp.

| Provider | Signal | Meaning | Gate Handling | Source |
| --- | --- | --- | --- | --- |
| **ChatGPT / OpenAI** | Missing/corrupt `.auth.json`, expired token without `refresh_token`, `/oauth/token` HTTP `400`/`401`/`403`, or inference HTTP `401`/`403` | Invalid/expired OAuth credentials or workspace permission denial (`job-hunter auth` required) | Hard stop -> `paused` | `src/integrations/llm/chatgpt/auth.ts`, [OpenAI Error Codes](https://platform.openai.com/docs/guides/error-codes) |
| **ChatGPT / OpenAI** | `/oauth/token` HTTP `429` during token refresh | OAuth token endpoint rate-limited | `RateLimitError` (`classify_429` -> `cooling_down`, not charged to listing) | OAuth / HTTP 429 spec |
| **ChatGPT / OpenAI** | `/oauth/token` HTTP `5xx` or network error during token refresh | Transient OAuth upstream outage | Transient transport error (per-job BullMQ retry; not `AuthenticationError`) | `src/integrations/llm/chatgpt/auth.ts` |
| **ChatGPT / OpenAI** | HTTP `429` or SSE `error` / `response.failed` event with `error.type === "usage_limit_reached"` | ChatGPT subscription (Plus/Pro/Team) usage window exhausted (`plan_type`, `resets_at`, `limit_window_minutes`) | `classify_429` -> **`HARD_LIMIT`** (`paused`, retains `resets_at`) | `openai/codex` (`codex-rs/codex-api/src/api_bridge.rs`; note: `chatgpt.com/backend-api/codex/responses` is an undocumented subscription backend, so any unrecognised shape falls back to `UNKNOWN`) |
| **ChatGPT / OpenAI** | HTTP `429` or SSE `error` / `response.failed` event with `error.type === "usage_not_included"` or `error.code === "usage_not_included"` | Model or usage not included in current plan | `classify_429` -> **`HARD_LIMIT`** (`paused`) | `openai/codex` (`api_bridge.rs`, `sse/responses_error.rs`) |
| **ChatGPT / OpenAI** | HTTP `429` or SSE `error` / `response.failed` event with `error.type === "insufficient_quota"` or `error.code` in `insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `organization_usage_limit_exceeded` | Prepaid credits depleted or monthly spend/usage limit reached | `classify_429` -> **`HARD_LIMIT`** (`paused`) | [OpenAI Error Codes](https://platform.openai.com/docs/guides/error-codes), [Spend Limits](https://developers.openai.com/api/docs/guides/spend-limits.md), `openai/codex` |
| **ChatGPT / OpenAI** | HTTP `429` or SSE `error` / `response.failed` event with `error.code` in `rate_limit_exceeded`, `slow_down`, or `error.type === "rate_limit_error"` | Per-minute RPM/TPM limit or ramp-rate throttling | `classify_429` -> **`TRANSIENT`** (`cooling_down`) | [OpenAI Error Codes](https://platform.openai.com/docs/guides/error-codes), [Rate Limits](https://platform.openai.com/docs/guides/rate-limits) |
| **Gemini** | Missing `GEMINI_API_KEY`, HTTP `401` (`UNAUTHENTICATED`), or HTTP `403` (`PERMISSION_DENIED`) | Missing/invalid/leaked API key, project restricted, verification needed, or delinquent billing | Hard stop -> `paused` | [Gemini API Errors](https://ai.google.dev/gemini-api/docs/api-errors), [Troubleshooting](https://ai.google.dev/gemini-api/docs/troubleshooting) |
| **Gemini** | HTTP `400` (`INVALID_ARGUMENT`) with `error.details[]` `ErrorInfo.reason === "API_KEY_INVALID"` | Invalid API key string on `generateContent` (`error.code` is numeric `400`, `error.status` is `"INVALID_ARGUMENT"`) | Hard stop -> `paused` | [GenerateContent API Errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true), [AIP-193](https://google.aip.dev/193) |
| **Gemini** | HTTP `400` with `error.status === "FAILED_PRECONDITION"` (or `error.code === "failed_precondition"`) | Billing/region prerequisite not met (e.g. free tier unavailable in country without billing) | Hard stop -> `paused` | [GenerateContent API Errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true) |
| **Gemini** | HTTP `402` (`RESOURCE_EXHAUSTED` / `payment_required`) | Prepay credit balance depleted (`$0`) | Hard stop -> `paused` | [GenerateContent API Errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true), [Gemini Billing](https://ai.google.dev/gemini-api/docs/billing) |
| **Gemini** | HTTP `429` with `error.details[]` `QuotaFailure.violations[]` where `quotaId` matches `/PerDay/i` or `quotaValue` is `0` / `"0"` (or Interactions API `error.code === "quota_exceeded"`) | Daily quota (RPD/TPD) exhausted or zero free-tier quota (`generateContent` uses numeric `error.code: 429`, `error.status: "RESOURCE_EXHAUSTED"`, and `error.details[]`) | `classify_429` -> **`HARD_LIMIT`** (`paused`) | [GenerateContent API Errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true), [`google/rpc/error_details.proto`](https://raw.githubusercontent.com/googleapis/googleapis/master/google/rpc/error_details.proto) |
| **Gemini** | HTTP `429` with `error.details[]` `QuotaFailure.violations[]` where all violations match `/PerMinute/i` (or Interactions API `error.code` in `rate_limit_exceeded`, `too_many_requests`) and no `HARD_LIMIT` violation is present | Confirmed per-minute RPM/TPM rate limit | `classify_429` -> **`TRANSIENT`** (`cooling_down`) | [`google/rpc/error_details.proto`](https://raw.githubusercontent.com/googleapis/googleapis/master/google/rpc/error_details.proto), [Gemini API Errors](https://ai.google.dev/gemini-api/docs/api-errors) |
| **Gemini** | HTTP `429` (`status: "RESOURCE_EXHAUSTED"`) without `QuotaFailure` `PerDay`/`PerMinute` disambiguation | Ambiguous `RESOURCE_EXHAUSTED` (could be RPM, TPM, RPD, or 10-minute spend limit) | `classify_429` -> **`UNKNOWN`** (handled as `TRANSIENT`) | [GenerateContent API Errors](https://aistudio.google.com/docs/api-errors.md?generate-content=true) |
| **Groq** | Missing `GROQ_API_KEY`, or HTTP `401` / `403` | Missing/invalid API key or permission restriction | Hard stop -> `paused` | [Groq Error Codes](https://console.groq.com/docs/errors) |
| **Groq** | HTTP `400` with `error.code === "blocked_api_access"` | Organization monthly spend limit reached | Hard stop -> `paused` | [Groq Spend Limits](https://console.groq.com/docs/spend-limits) |
| **Groq** | HTTP `429` with header `x-ratelimit-remaining-requests === "0"` | Daily request limit (**RPD**) exhausted (`*-requests` headers always refer to RPD) | `classify_429` -> **`HARD_LIMIT`** (`paused`, retains `Retry-After` / `x-ratelimit-reset-requests` as `reset_at`) | [Groq Rate Limits](https://console.groq.com/docs/rate-limits) |
| **Groq** | HTTP `429` with header `x-ratelimit-remaining-tokens === "0"` and `x-ratelimit-remaining-requests !== "0"` | Per-minute token limit (**TPM**) exhausted (`*-tokens` headers always refer to TPM) | `classify_429` -> **`TRANSIENT`** (`cooling_down`) | [Groq Rate Limits](https://console.groq.com/docs/rate-limits) |
| **Groq** | HTTP `429` where neither `x-ratelimit-remaining-requests` nor `x-ratelimit-remaining-tokens` is `"0"` | Undisambiguated 429 (could be RPM or daily TPD; `retry-after` alone does not prove per-minute vs. daily token limit) | `classify_429` -> **`UNKNOWN`** (handled as `TRANSIENT`; long `retry-after` escalates via cooldown cap) | [Groq Rate Limits](https://console.groq.com/docs/rate-limits) |
| **All providers** | Malformed, non-JSON, empty, or oversized error body on HTTP `429` without confirmed headers | Unparseable or undocumented 429 response | `classify_429` -> **`UNKNOWN`** (handled as `TRANSIENT`) | Proposal contract |

## State machine, timing rules, and item-handling contract

A plain TypeScript reducer implements the gate without a state-machine dependency.
The migrated ChatGPT provider uses the public Responses API. Its documented
`subscription_sharing_usage_limit_exceeded` stops the gate; direct-admission
and `subscription_sharing_usage_unavailable` 503 responses retain bounded
per-item backoff and do not erase credentials.

### Gate identity and provider switching

- The persisted `assessment_gate` row records the active `provider` (`'chatgpt' | 'gemini' | 'groq'`).
- The single `workers` process owns the effective `MODEL_PROVIDER` runtime configuration; Web and CLI read the persisted `assessment_gate.provider` from SQLite for display and resume validation.
- **Provider switch behavior:**
  - Checked on the assessment worker's 5s periodic reconciler ticks (so a switch is detected even while the Redis queue is paused) and before claiming any item.
  - Switching `MODEL_PROVIDER` is an intentional configuration-change override: it atomically resets `assessment_gate` in SQLite to `running` for `configuredProvider` (logging an `assessment_state_transition` with `trigger: 'provider_changed'`), discarding the previous provider's `reset_at` / pause state and unpausing `queues.assessment`.
- **Auth command scoping:** `pnpm job-hunter auth` only arms manual resume if `authenticate()` succeeds **and** `assessment_gate.state === 'paused'` with `assessment_gate.provider === 'chatgpt'`. It never clears a `gemini` or `groq` pause.

### States

`running | cooling_down | paused`

SQLite `assessment_gate` is authoritative: workers check SQLite immediately before every LLM request (`onBeforeRequest`). Only `running` processes items freely. Both `cooling_down` (once `now >= cooldown_until`) and `paused` (once `resume_requested === 1`) use the **same probe protocol** to allow the single next eligible assessment item to run an LLM request (`concurrency: 1`).

### Cooldown timing, `Retry-After` / `reset_at` precedence, and manual-override policy

1. **Defaults (configurable via environment):**
   - `ASSESSMENT_COOLDOWN_BASE_MS`: `10_000` (10s)
   - `ASSESSMENT_COOLDOWN_MAX_DELAY_MS`: `60_000` (60s cap for calculated exponential backoff when no server delay is provided)
   - `ASSESSMENT_COOLDOWN_MAX_FAILURES`: `2` (consecutive failed cooldown probes after initial entry)
   - `ASSESSMENT_COOLDOWN_MAX_MS`: `90_000` (90s maximum total time spent in `cooling_down`)
2. **Provider delay extraction and multi-hint precedence:**
   - Extract all valid reset/retry delay hints present on the response (`Retry-After` header in seconds or HTTP-date, ChatGPT `error.resets_at` or `"try again in <n>s|ms"`, Gemini `RetryInfo.retryDelay`, Groq exhausted `x-ratelimit-reset-*`).
   - Validation: non-finite, `<= 0`, or unparseable values are ignored.
   - When multiple valid hints exist on a response, `retryAfterMs` is the **maximum (latest)** hint so the worker never retries earlier than any server instruction.
   - `reset_at` (`now + retryAfterMs`) is stored un-clamped as a millisecond epoch timestamp in SQLite on both `'HARD_LIMIT'` and `'TRANSIENT'`/`'UNKNOWN'` 429 responses.
   - Elapsed time in `cooling_down` uses `Math.max(0, now - entered_at)` to guard against wall-clock jumps. `cooldown_until` is an enforced minimum wait (not a hard real-time deadline).
3. **Automatic cooldown wait vs. `90s` max-cooldown escalation:**
   - For `'TRANSIENT'` or `'UNKNOWN'` 429s, let `fallbackMs = Math.min(ASSESSMENT_COOLDOWN_MAX_DELAY_MS, ASSESSMENT_COOLDOWN_BASE_MS * 2 ** failures)` (`10s` on initial entry where `failures = 0`, `20s` after 1st failed cooldown probe where `failures = 1`).
   - Required automatic wait is `waitMs = retryAfterMs !== null ? Math.max(retryAfterMs, fallbackMs) : fallbackMs`.
   - **Immediate escalation when `waitMs` exceeds the automatic cooldown budget:** If `elapsedInCooldownMs + waitMs > ASSESSMENT_COOLDOWN_MAX_MS` (for example, `Retry-After: 300`), automatic cooldown cannot wait that long, so the gate **transitions immediately to `paused`** and stores `reset_at = now + waitMs` in SQLite.
4. **Manual resume vs. `reset_at` policy (informed user override):**
   - Manual resume (`POST /api/inbox/resume` or `pnpm job-hunter resume`) is rejected (`409 Conflict`) while the gate is in `cooling_down`.
   - Once the gate is in `paused`, **explicit manual resume is an intentional user override** (for example, after adding prepaid credits, raising a spend limit, rotating an API key, or choosing to test recovery early).
   - When `reset_at !== null && reset_at > now`, the Web UI paused banner informs the user: *"Provider reset time: <formatted resetAt>. Clicking Resume now will test one queued listing immediately (before the provider's reset time)."*
   - If the provider limit is still active when the manual probe runs, that single probe receives 429/401/403 and immediately re-pauses the gate with the latest `reset_at` without failing the listing.

### Unified probe protocol, lease loss, and late completion outcomes

1. **Skip check & stage-generation capture before claiming a probe:**
   - Before touching `assessment_gate`, `assessJob` checks `store.needsStage(id, 'assessment')`, `job?.status === 'active'`, and `job?.listing_text !== null`, and captures the listing's `expectedStageGeneration` (`store.stages(id).find((s) => s.stage === 'assessment')?.generation`). If not eligible, `assessJob` returns `{ kind: 'skipped' }` immediately — no probe is claimed, no LLM call is made, and the worker moves to the next waiting job.
2. **Candidate documents check (`loadCandidateDocuments`) before LLM request:**
   - If `cv.md` or `candidate-profile.md` cannot be read (`CandidateDocumentsError`), a missing/unreadable candidate document transitions the gate to `paused` and defers the job back to `<wait>` via `Worker.RateLimitError()` without failing the listing.
3. **Probe claim and lease (`probe_token`, `probe_lease_until`):**
   - Immediately before the LLM request (`onBeforeRequest`), `store.acquireAssessmentSlot(now, configuredProvider, token)` re-reads SQLite `assessment_gate`:
     - If `state === 'running'`: returns `{ action: 'run_normal' }`.
     - If `state === 'cooling_down'`:
       - If `now < cooldown_until`: returns `{ action: 'defer_cooldown', waitMs: cooldown_until - now }`.
       - If `probe_token !== null && probe_lease_until > now`: returns `{ action: 'defer_paused' }`.
       - Otherwise: claims the probe (`probe_token = token`, `probe_lease_until = now + 180_000`) and returns `{ action: 'run_probe', mode: 'cooling_down', probeToken: token }`.
     - If `state === 'paused'`:
       - If `(probe_token !== null && probe_lease_until > now)` or `resume_requested === 0`: returns `{ action: 'defer_paused' }`.
       - Otherwise: claims the probe (`resume_requested = 0`, `probe_token = token`, `probe_lease_until = now + 180_000`, advancing `heartbeats_revision`) and returns `{ action: 'run_probe', mode: 'paused', probeToken: token }`.
   - While a probe is in flight, an unref'd 60s timer renews `probe_lease_until = Date.now() + 180_000` (`WHERE singleton=1 AND probe_token=? AND probe_lease_until>?`). If renewal returns `false` (ownership lost), the worker aborts its per-request `AbortController` (`ProbeLeaseLostError`, which defers via `Worker.RateLimitError()` without failing the item).
   - **Expired probe lease cleanup (on the 5s reconciler tick):**
     - In `paused`: clears `probe_token = null`, `probe_lease_until = 0`, `resume_requested = 0`, sets `last_error = 'Recovery test timed out; click Resume to try again'`, advances `heartbeats_revision`, and logs `assessment_state_transition` (`trigger: 'probe_lease_expired'`).
     - In `cooling_down`: increments `failures`, computes `waitMs`, and either transitions `cooling_down -> paused` (if `failures >= 2` or `elapsed + waitMs > 90s`) or sets `cooldown_until = now + waitMs` with `probe_token = null`.
4. **Completion, late results, and checkpoint persistence:**
   - **Both probe success and probe failure transitions on `assessment_gate` check `WHERE singleton=1 AND probe_token=? AND probe_lease_until>?`:** if a request finishes after its lease expired (or after a provider switch), its gate transition is a no-op and never modifies the newer gate state.
   - **Checkpoint persistence (`store.saveAssessment`):** `saveAssessment(id, assessment, expectedStageGeneration, probeToken)` checks `WHERE job_id=? AND stage='assessment' AND state='pending' AND (? IS NULL OR generation=?)` without checking `jobs.status = 'active'`. This preserves completed work if a user hid the listing mid-request while preventing an old response from overwriting a newer `reassess`/`retry` generation (`TD-006`). If `probeToken` matches the active, unexpired `assessment_gate.probe_token`, the gate reopens to `running` in the same SQLite transaction; if the probe lease had already expired, the valid assessment is still saved for the listing while leaving `assessment_gate` untouched.
   - **Late errors after lease expiry:** If an expired probe fails with `401`/`403`/`429`/`CandidateDocumentsError`/`ProbeLeaseLostError`, it throws `Worker.RateLimitError()` without calling `store.failStage`; if it fails with an item/5xx error, it calls `store.failStage` for that listing without mutating `assessment_gate`.

| Current Gate State | Outcome of Eligible Item | Item Stage & Retry Effect | Gate Transition (Fenced by `probe_token` and `probe_lease_until > now`) |
| --- | --- | --- | --- |
| `running` | `{ kind: 'skipped' }` (`!needsStage`, inactive, or `listing_text === null`) | None (no LLM request made) | Stay `running` |
| `running` | `{ kind: 'completed' }` | Checkpoint saved, stage `'complete'` | Stay `running` |
| `running` | `AuthenticationError` (`401`/`403`/hard stop), `CandidateDocumentsError`, or `RateLimitError` (`HARD_LIMIT`) | Not failed; returned to `<wait>` via `Worker.RateLimitError()` (`attemptsMade` unchanged) | `running -> paused` (alert banner shown) |
| `running` | `RateLimitError` (`TRANSIENT` or `UNKNOWN`) | Not failed; returned to `<wait>` via `Worker.RateLimitError()` (`attemptsMade` unchanged) | `running -> cooling_down` (or immediately `-> paused` if `waitMs > 90s`) |
| `running` | Item or transient upstream error (invalid model JSON, schema validation, safety refusal, `400`/`413` `context_length_exceeded`, HTTP `5xx`, network/timeout) | `store.failStage(...)` + BullMQ retry (`attemptsMade` incremented) | Stay `running` |
| `cooling_down` (probe) | `{ kind: 'completed' }` | Checkpoint saved and gate reopened in **one SQLite transaction** | `cooling_down -> running` (`failures = 0`, `probe_token = null`) |
| `cooling_down` (probe) | `AuthenticationError`, `CandidateDocumentsError`, or `RateLimitError` (`HARD_LIMIT`) | Not failed; returned to `<wait>` via `Worker.RateLimitError()` | `cooling_down -> paused` (`probe_token = null`) |
| `cooling_down` (probe) | `RateLimitError` (`TRANSIENT` or `UNKNOWN`) | Not failed; returned to `<wait>` via `Worker.RateLimitError()` | Increment `failures`; if `failures >= 2` or `elapsed + waitMs > 90s` -> `paused`, else `cooling_down -> cooling_down` with new `cooldown_until` |
| `cooling_down` (probe) | Item or transient upstream error (invalid model JSON, schema failure, safety refusal, `400`/`413`, HTTP `5xx`, network/timeout) | `store.failStage(...)` + BullMQ retry | Increment `failures` and apply backoff wait (`cooling_down -> cooling_down` or `-> paused` if `failures >= 2` or `elapsed + waitMs > 90s`) — never spins without backoff |
| `paused` (manual resume probe) | `{ kind: 'completed' }` | Checkpoint saved and gate reopened in **one SQLite transaction** | `paused -> running` (`failures = 0`, `resume_requested = 0`, `probe_token = null`) |
| `paused` (manual resume probe) | `AuthenticationError`, `CandidateDocumentsError`, or `RateLimitError` (`HARD_LIMIT` / `TRANSIENT` / `UNKNOWN`) | Not failed; returned to `<wait>` via `Worker.RateLimitError()` | Stay `paused` (`resume_requested = 0`, `probe_token = null`, update `last_error` / `reset_at`, re-pause Redis queue) |
| `paused` (manual resume probe) | Item or transient upstream error (invalid model JSON, `400`/`413`, HTTP `5xx`, network/timeout) | `store.failStage(...)` + BullMQ retry (so a poison listing cannot block future resumes forever) | Stay `paused` (`resume_requested = 0`, `probe_token = null`, update `last_error`, re-pause Redis queue) |

### BullMQ `6.7.6` public API coordination (no custom Redis Lua scripts)

1. **BullMQ `6.7.6` rate-limiter configuration (`src/infra/bullmq.ts`):**
   - Configure the `'assessment'` queue and worker with `await this.queues.assessment.setGlobalRateLimit(1_000_000_000, 1)` and `limiter: { max: 1_000_000_000, duration: 1 }` so `moveToActive-11.lua` honors `<prefix>:assessment:limiter` across restarts while normal `running` throughput is unthrottled.
2. **Three desired Redis queue states reconciled via BullMQ's public methods (`reconcileAssessmentGate`):**
   - SQLite `assessment_gate` is authoritative and is re-checked synchronously before every LLM request (`acquireAssessmentSlot`).
   - `reconcileAssessmentGate` runs on worker startup, after gate state changes, and on a 5s timer in the assessment worker (serialized per `ReviewQueues` instance via `this.reconcileChain`; if a cross-process `web`/`cli` resume and a worker tick ever interleave in Redis, the synchronous SQLite check before every LLM call prevents early execution and the next 5s worker tick corrects the Redis queue state):
     1. **Paused (`await queue.pause()` + `await queue.removeRateLimitKey()`):** when `(gate.probe_token !== null && gate.probe_lease_until > now)` **or** `(gate.state === 'paused' && gate.resume_requested === 0)`.
     2. **Rate-limited (`await queue.rateLimit(gate.cooldown_until - now)` when entering/updating cooldown or if the limiter key is absent, + `if (await queue.isPaused()) await queue.resume()`):** when `gate.state === 'cooling_down' && gate.probe_token === null && now < gate.cooldown_until`.
     3. **Open (`await queue.removeRateLimitKey()` + `if (await queue.isPaused()) await queue.resume()`):** when `gate.state === 'running'`, **or** `(gate.state === 'cooling_down' && gate.probe_token === null && now >= gate.cooldown_until)`, **or** `(gate.state === 'paused' && gate.probe_token === null && gate.resume_requested === 1)`.
   - In `ReviewQueues.startWorker` and `syncFailures`, `Worker.RateLimitError()` (`error.message === Worker.RateLimitError().message`) never calls `store.failStage(...)`.
3. **Manual resume (`queues.resumeAssessment(store)`):**
   - If `state === 'running'`: idempotent; ensures Redis queue is unpaused and returns current state.
   - If `state === 'cooling_down'`: rejects with `409 Conflict` (`Assessment cooldown is active; automatic probe scheduled`).
   - If `state === 'paused'`:
     - If `probe_token !== null && probe_lease_until > now` or `resume_requested === 1`: idempotent; ensures Redis queue is unpaused (when `probe_token === null`) and returns current state (`'probing'` or `'waiting_for_job'`).
     - Otherwise: sets `resume_requested = 1` in SQLite, then calls `reconcileAssessmentGate(store)` (plus `scheduleListing` if `<wait>` is empty and SQLite has an eligible pending assessment). If Redis throws, reverts `resume_requested = 0` in SQLite (when `probe_token IS NULL`) and rethrows so the UI/CLI reports the failure and keeps **Resume** retryable.

### Transition logging

- Log every state transition via `deliveryEvent` (`src/infra/worker-diagnostics.ts`):
  - `event: 'assessment_state_transition'`
  - `provider`: `'chatgpt' | 'gemini' | 'groq'`
  - `from_state`, `to_state`
  - `trigger` (redacted status/reason or `'manual_resume'` / `'provider_changed'` / `'probe_lease_expired'`)
  - `classify_429`: `'TRANSIENT' | 'HARD_LIMIT' | 'UNKNOWN' | null`
  - `elapsed_ms`: time spent in `from_state`

## Scope and implementation slices

### Slice 1: Centralized `classify_429` and Provider Error Classification (`src/integrations/llm/`)

1. **Single `classify_429` function (`src/integrations/llm/classify.ts`):**
   - Implement `classify_429(response: RateLimitResponseInput): 'TRANSIENT' | 'HARD_LIMIT' | 'UNKNOWN'` and `parseRetryAfterMs(...)` (returning the maximum of all valid delay hints on the response) in one module.
   - Enforce strict input bounds (truncate/ignore bodies over 64 KB, catch JSON parse errors, never echo raw upstream bodies into error messages).
2. **Typed provider errors (`src/integrations/llm/types.ts`):**
   - `AuthenticationError` (for `401`/`403`, missing/corrupt local credentials, OAuth refresh 4xx, Gemini `402` & `400` `API_KEY_INVALID`/`FAILED_PRECONDITION`, Groq `400` `blocked_api_access`).
   - `RateLimitError` (carries `classification: 'TRANSIENT' | 'HARD_LIMIT' | 'UNKNOWN'`, `retryAfterMs: number | null`).
   - `CandidateDocumentsError` (in `src/infra/candidate-documents.ts` / `types.ts` for missing/unreadable `cv.md` or `candidate-profile.md`).
3. **Adapter updates (`chatgpt/request.ts`, `chatgpt/auth.ts`, `gemini/request.ts`, `groq/request.ts`):**
   - Classify HTTP error responses and ChatGPT SSE `error` and `response.failed` events.
   - In `chatgpt/auth.ts`, map OAuth `/oauth/token` HTTP `429` to `RateLimitError`, `400`/`401`/`403` to `AuthenticationError`, and `5xx` to transient `Error`.

### Slice 2: SQLite Gate Persistence and BullMQ Queue Coordination (`src/infra/sqlite.ts`, `src/infra/bullmq.ts`, `src/workflow/assess-job.ts`)

1. **SQLite schema (`assessment_gate` table in `src/infra/sqlite.ts`):**
   - `assessment_gate`: `singleton INTEGER PRIMARY KEY CHECK(singleton=1)`, `provider TEXT NOT NULL`, `state TEXT NOT NULL CHECK(state IN ('running','cooling_down','paused'))`, `failures INTEGER NOT NULL DEFAULT 0`, `entered_at INTEGER NOT NULL`, `cooldown_until INTEGER NOT NULL DEFAULT 0`, `reset_at INTEGER`, `resume_requested INTEGER NOT NULL DEFAULT 0 CHECK(resume_requested IN (0,1))`, `probe_token TEXT`, `probe_lease_until INTEGER NOT NULL DEFAULT 0`, `last_error TEXT NOT NULL DEFAULT ''`, `last_classification TEXT`.
   - Advance `heartbeats_revision` in `inbox_revision_state` on every gate state change and atomically inside `saveAssessment` when a probe reopens the gate.
2. **Workflow & BullMQ integration (`src/workflow/assess-job.ts`, `src/infra/bullmq.ts`):**
   - `assessJob` returns `{ kind: 'skipped' } | { kind: 'completed' }`, captures `expectedStageGeneration`, and invokes an optional `onBeforeRequest` callback after verifying `needsStage`, `listing_text`, and `loadDocuments()` so `acquireAssessmentSlot` runs immediately before the actual LLM request.
   - `ReviewQueues.startWorker` configures `setGlobalRateLimit(1_000_000_000, 1)` + `limiter: { max: 1_000_000_000, duration: 1 }`, runs the 5s `reconcileAssessmentGate` loop (cleaned up on `worker.close()`), and enforces the probe protocol and `Worker.RateLimitError()` deferral.

### Slice 3: Web UI Alert Banner & CLI Manual Resume (`src/app/`, `src/entrypoints/cli.ts`)

1. **Operational health contract (`src/app/operational-contract.ts`, `src/app/inbox-api.ts`, `src/app/inbox-stream.ts`):**
   - Extend `healthSchema` with `assessment` status:
     - `state`: `'running' | 'cooling_down' | 'paused'`
     - `provider`: `'chatgpt' | 'gemini' | 'groq'`
     - `reason`: `string | null`
     - `resetAt`: `string | null` (ISO timestamp when known)
     - `resumeState`: `'idle' | 'waiting_for_job' | 'probing'`
2. **Web Inbox alert banner (`src/app/operational-alerts.tsx`, `src/app/live-inbox.tsx`, `src/app/api/inbox/resume/route.ts`):**
   - When `health.assessment.state === 'paused'`, render a persistent `.operational-alert` banner showing the provider, safe actionable reason, optional reset time (including the notice that clicking **Resume** before `resetAt` will immediately test one queued listing as a manual override), and:
     - when `resumeState === 'idle'`: a **Resume** button (`POST /api/inbox/resume`);
     - when `resumeState === 'waiting_for_job'`: `"Resume armed — waiting for the next queued listing to test recovery."`;
     - when `resumeState === 'probing'`: `"Testing provider recovery on the next queued listing…"`;
     - if `POST /api/inbox/resume` fails (e.g. Redis unavailable): display an inline `role="alert"` message while keeping **Resume** enabled.
3. **CLI `resume` command (`src/entrypoints/cli.ts`):**
   - Add `pnpm job-hunter resume` to arm manual resume and unpause the Redis queue (reporting JSON `{ state, provider, resumeState }`), and arm resume after `pnpm job-hunter auth` when `paused` on `chatgpt`.

### Slice 4: Verification & System-of-Record Documentation

1. **Unit, workflow, queue, and browser tests:**
   - Sanitized real-shape provider fixtures for `classify_429` and non-429 hard stops across `chatgpt` (HTTP + SSE `error` and `response.failed`), `gemini` (`generateContent` numeric `code` + `status` + `details[]` `ErrorInfo`/`QuotaFailure`/`RetryInfo`), and `groq` (`x-ratelimit-*` headers + `blocked_api_access`), plus multi-hint maximum delay selection and malformed/non-JSON/empty/oversized bodies (`test/assessment-transport.test.mjs`).
   - Gate state-machine and timing tests covering:
     - all transitions and transition log events;
     - `Retry-After` > `90s` (and 48h `Retry-After`) immediate escalation to `paused` with un-clamped `reset_at`, plus manual resume override while `now < reset_at`;
     - skipped item (`!needsStage` / missing text) during probe does not claim a probe or reopen the gate;
     - `CandidateDocumentsError` pauses without failing the item, and ordinary item/5xx errors during a cooldown probe increment `failures` and apply backoff rather than spinning across the backlog;
     - expired-lease transitions in both `paused` (returning to `'idle'`) and `cooling_down` (incrementing `failures`, extending backoff or escalating to `paused`), plus `probe_token` / `probe_lease_until > now` fencing rejecting late success/failure results after lease expiry;
     - `hide -> in-flight assessment completes -> restore` preserving the saved assessment checkpoint, and `expectedStageGeneration` preventing a stale response from overwriting a newer `reassess`/`retry` generation;
     - provider switch detection via `reconcileAssessmentGate` while the queue is paused, and `job-hunter auth` scoping (`chatgpt` only).
   - Isolated Redis queue tests (`test/workers.queue.mjs`) against BullMQ `6.7.6` covering:
     - worker restart honoring active `cooling_down` rate-limit TTL (`limiter: { max: 1_000_000_000, duration: 1 }`) and `paused` state;
     - a multi-job waiting backlog (5+ jobs) where job #1 hits 429/401, pauses the queue without failing any job or touching an ordinary retry-delayed job, and after manual resume + job #1 probe success, all remaining waiting jobs complete automatically;
     - concurrent web/CLI `resumeAssessment` vs. worker `reconcileAssessmentGate` tick, and Redis failure during manual `resume` reverting `resume_requested = 0` in SQLite so Resume remains retryable.
   - Browser/UI tests (`test/inbox-api.test.mjs`, `test/inbox-stream.test.mjs`, `test/v2/review.spec.ts`, `test/web-next.browser.mjs`) covering the paused banner states (`idle` with pre-`resetAt` override notice, `waiting_for_job`, `probing`, error on resume) and live SSE updates.
2. **Historical failed assessments & documentation updates:**
   - Existing `failed` stages in `jobs.sqlite` are **not** automatically reset on migration; they remain explicit user opt-in via UI **Retry** or `pnpm job-hunter retry --stage assessment --id <id>` (`src/entrypoints/cli.ts:484`).
   - Update `ARCHITECTURE.md`, `docs/product-specs/holistic-assessment.md`, `docs/product-specs/review-inbox-and-alerts.md`, `docs/generated/db-schema.md`, `docs/QUALITY_SCORE.md`, and `docs/exec-plans/tech-debt-tracker.md` (marking `TD-002` resolved and recording accepted trade-offs below).

## Accepted trade-offs and triggers to revisit

- **Interrupted mid-deferral lock loss / stall:** If Redis disconnects or the worker crashes at the exact moment `Worker.RateLimitError()` calls `moveToWait` and BullMQ later marks that single in-flight job `'failed'` with a stall/lock-loss reason rather than `Worker.RateLimitError().message`, `syncFailures` will mark that one listing `'failed'` (recoverable via the UI **Retry** button or `pnpm job-hunter retry --stage assessment --id <id>`) while the rest of the backlog remains protected in `<wait>`. *Trigger to revisit:* If mid-deferral Redis disconnects or lock losses cause listings to be marked `'failed'` in practice.
- **Single `workers` process assumption:** Multiple concurrent `workers` processes are unsupported (matching existing `ARCHITECTURE.md` constraints for process-local ChatGPT OAuth refresh and `FIRECRAWL_CONCURRENCY`, alongside BullMQ `setGlobalConcurrency(1)` on `assessment`). *Trigger to revisit:* If Job Hunter is ever deployed with multiple `workers` processes.
- **No separate Redis queue-sync banner:** If Redis is reachable by `redis-health.ts` but a queue `pause`/`resume` command fails transiently, the 5s worker reconciler retries and logs `[worker] assessment` to stderr (and restarting `workers` or running `pnpm job-hunter repair --stage assessment` reconciles on demand). *Trigger to revisit:* If the assessment queue is ever observed stuck paused in Redis while SQLite reports `running` and `redis: 'ready'`.
- **Provider-wide HTTP `5xx` or network circuit-breaking:** HTTP `5xx` and network timeouts in `running` continue using BullMQ's 3-attempt per-job exponential backoff. *Trigger to revisit:* If sustained upstream `5xx` outages exhaust retries across multiple queued listings.
- **Single listing larger than account TPM cap:** HTTP `400`/`413` `context_length_exceeded` errors fail the individual item, but if a listing is smaller than the model's context window yet larger than a low-tier account's total TPM cap and returns `429` without a per-request error code, the non-destructive 429 rule pauses the gate and surfaces the error in the banner. *Trigger to revisit:* If oversized job descriptions on low-TPM free tiers cause recurring false-positive pauses.

## Verification path

1. `pnpm typecheck && pnpm check && pnpm test`
2. `pnpm test:queue`
3. `pnpm test:browser`

## Risks and blockers

- **BullMQ `6.7.6` rate-limiter requirement:** `moveToActive-11.lua` only checks `<prefix>:assessment:limiter` when `maxJobs` is set. Configuring `setGlobalRateLimit(1_000_000_000, 1)` and `limiter: { max: 1_000_000_000, duration: 1 }` enables `queue.rateLimit(waitMs)` across restarts without throttling normal throughput.

## Open decisions

- None currently blocking implementation. Provider and account changes must not
  let a late probe update a newer gate.

## Progress log

- 2026-11-14: Researched official error and rate-limit documentation for OpenAI/ChatGPT, Google Gemini, and Groq; validated proposal against Job Hunter's architecture and confirmed design decisions with the user. Created initial execution plan.
- 2026-11-15: Simplified plan to use BullMQ's public queue API (`queue.pause()`, `queue.resume()`, `queue.rateLimit(waitMs)` with `limiter: { max: 1_000_000_000, duration: 1 }`, and `Worker.RateLimitError()`) + SQLite `assessment_gate`, added small targeted fixes (synchronous pre-request SQLite check, token-fenced late-probe completion/failure, `expectedStageGeneration` guard on `saveAssessment`), and documented accepted single-worker / mid-deferral crash trade-offs with explicit triggers to revisit.
- 2026-11-15: Added a separate state-machine evaluation; implementation choice and ChatGPT migration coordination remain open.
- 2026-11-16: ChatGPT migration completed. User approved a plain TypeScript
  reducer and adapting the gate to the migrated provider. Baseline typecheck,
  check, and all 533 tests passed. Public plan 503s remain transient.
- 2026-11-16: Started standalone provider classification in
  `src/integrations/llm/classify.ts` with four passing focused tests. This is
  not wired into any provider or queue and does not yet cover all specified
  signals or retry hints. Next: complete the classifier and adapter regression
  tests before implementing the persisted gate; no backlog protection exists yet.
- 2026-11-16: Added typed classifications to the current provider HTTP paths,
  a TypeScript transition reducer, initial SQLite gate/lease methods, and a
  stage-generation check for assessment checkpoints. Focused transport, gate,
  and workflow tests passed. Gate persistence is incomplete and is not
  connected to the worker; lease cleanup, atomic probe checkpointing, queue
  reconciliation, manual resume, health/UI, and end-to-end verification remain.
  In particular, no backlog protection is active yet.
- 2026-11-16: Connected the gate to the assessment worker, added an atomic
  probe/checkpoint path and CLI resume. A Redis test demonstrated one hard-limit
  backlog and recovery, and typecheck, check, and 46 focused tests passed.
  This is not feature-complete: resume API/UI, logging, configurable policy,
  additional restart/race/error coverage, and full required verification remain.
- 2026-11-16: Wired the inbox banner, same-origin resume endpoint, auth-triggered
  ChatGPT recovery, structured transition events, and configurable cooldown
  policy. Added browser recovery/error coverage and provider streamed-error
  regression tests. A complete verification pass before the final streamed
  error fix passed typecheck, check, 556 tests, 36 queue tests, and 63 browser
  tests; final verification is running again. The plan remains active because
  the comprehensive restart, concurrent resume, and failure-path cases above
  have not all been demonstrated.
- 2026-11-16: The full standard suite passed with 558 tests, and the browser
  suite passed 41 Playwright and 22 production-browser tests. Redis-backed
  checks additionally confirmed paused-worker restart and simultaneous resume
  admit one held probe. A new Redis queue-read failure regression exposed an
  armed-resume rollback gap; fixed it and started the full verification path
  again. Remaining planned coverage includes cooldown restart, delayed-job
  preservation, and additional provider/fencing failure cases.
- 2026-11-16: Added cooldown-restart and hidden/late-probe checkpoint
  regressions. The new queue tests passed their assertions but the queue process
  did not exit; the restart test now waits for worker readiness before closing.
  A browser failure was traced to the health-test Redis stub returning `OK`
  instead of BullMQ's queue-count array. The stub now returns the expected
  response and the browser test cleans up its gate even on failure. Re-running
  all verification; delayed-job and further provider edge cases remain open.
- 2026-11-16: Typecheck, check, 560 default tests and all 63 browser tests
  passed after the stub fix. The cooldown-restart queue test failed because
  graceful worker shutdown waited for the cooldown to expire before restart;
  the test now simulates interrupted shutdown and is being rerun. This behavior
  also warrants checking shutdown responsiveness independently.
- 2026-11-16: The queue suite passed all 39 tests after simulating an interrupted
  restart; the cooldown remained enforced. One worker error was logged during
  forced shutdown. Continue with graceful cooldown shutdown responsiveness,
  delayed-job preservation, and the remaining provider and fencing cases
  before closing this plan.
- 2026-11-16: The Redis queue suite passed with graceful shutdown during an
   established cooldown, persisted cooldown after restart, a preserved delayed
   assessment, and missing candidate documents leaving the stage pending.
   Added provider-body, expired-probe, provider-switch, and failed manual-probe
   tests. An assessment deferral-marker reconciliation regression is now being
   checked; final verification and documentation closure remain.
- 2026-11-16: Fixed failure reconciliation treating BullMQ's rate-limit
  deferral marker as an exhausted assessment. The queue suite passed all 41
  tests, and typecheck, check, and 565 default tests passed. A focused test
  additionally confirmed that an ineligible listing cannot consume an armed
  probe. The concurrent browser run passed the recovery-banner test and all
  Playwright tests but failed an unrelated search-history test because its
  clock could not fast-forward to the past. The standalone rerun passed all
  41 Playwright and 22 production-browser tests. Review of the remaining
  planned cases is still required before closing.
- 2026-11-16: Added and passed an SSE regression covering the live transition
  from running to paused, armed, probing, and back to running, including the
  provider reset time. CLI tests now also verify ChatGPT auth leaves paused
  Gemini and Groq gates alone. Extended the production browser test to check
  the probing banner. Typecheck, check, and all 569 default tests passed;
  the updated browser verification passed 41 Playwright and 22 production
  browser tests. An additional focused test verifies an ordinary cooldown
  probe failure increases backoff while preserving the item error.
- 2026-11-16: Verified the structured transition event for a failed cooldown
  probe and added Gemini invalid-key, billing-prerequisite, and payment-required
  adapter regressions. Typecheck, check, and 573 default tests passed; a
  subsequent focused gate suite also passed with recovery-log coverage.
  Queue verification passed 41 tests; browser verification passed 41
  Playwright and 22 production-browser tests.
