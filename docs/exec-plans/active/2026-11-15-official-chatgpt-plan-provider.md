# Official ChatGPT Plan Provider

## Objective

Replace Job Hunter's borrowed Codex OAuth client and ChatGPT backend endpoint
with OpenAI's documented ChatGPT plan authorization flow and public Responses
API. Preserve subscription-backed assessment, the `chatgpt` provider name, and
the existing holistic assessment contract.

## Status and ownership

- Status: implementation in progress; offline checks pass, live acceptance pending.
- Owner: implementing agent.
- Current step: decide whether to run a returning sign-in and naturally timed
  live refresh; both have offline coverage but remain unverified against OpenAI.
- Evidence: on 2026-11-15 the user confirmed the isolated
  `demos/chatgpt-plan.mjs` sign-in and structured-output probe worked.
  The existing Codex token separately returned HTTP 401 with missing
  `api.responses.write` at the public endpoint.
- The demo validates one sign-in and inference, not production refresh,
  persistent account management, or recovery.

## Scope and out of scope

In scope:

- Production authorization, registration reuse, verified identity, protected
  credentials, refresh, and public Responses API requests.
- Safe transition from legacy credentials with an explicit fresh sign-in.
- Account-specific model discovery, configuration validation, error handling,
  offline regression tests, operational documentation, and live acceptance.

Out of scope:

- OpenAI Platform API-key billing or automatic fallback to it.
- Any fallback to Codex client IDs or `chatgpt.com/backend-api`.
- Changes to assessment prompts, report schema, SQLite job state, discovery,
  Gemini, or Groq.
- Implementing the separate queue cooldown/auth gate as part of this migration.
- Automatically reprocessing historical jobs or resetting failed assessments.
- Multiple saved accounts, account selection commands, and cross-process locks.

## Current implementation and boundaries

- `src/integrations/llm/chatgpt/auth.ts` uses a fixed borrowed Codex client,
  legacy token URLs, and an app-root `.auth.json` record.
- `src/integrations/llm/chatgpt/request.ts` calls the Codex backend Responses
  endpoint and consumes streamed text.
- `src/integrations/llm/chatgpt/index.ts` exposes authentication and assessment;
  `src/entrypoints/compose.ts` selects this adapter for `MODEL_PROVIDER=chatgpt`.
- `src/entrypoints/cli.ts` prints authorization URLs. Returning authorization
  must not print a URL containing a retained ID token.
- Keep OAuth, provider policy, validation, and response interpretation in
  integrations. Entrypoints own CLI interaction and composition; workflows
  remain provider-independent. No web credential payloads.

## Target behavior

### 1. Registration and sign-in

- Use the documented authorization endpoint, resource
  `https://api.openai.com/v1`, PKCE S256, fresh state and OIDC nonce, and
  `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`.
- Start the loopback callback listener on `127.0.0.1` before opening
  authorization. Preserve the exact callback URI through code exchange.
  Use a bounded timeout, cancellation, one-time callback consumption, Host/path/
  method checks, and deterministic cleanup.
- Initial registration uses `dynamic_agent_client`, the actual app name
  `Job Hunter`, and a stable, persisted host ID. Exchange the code with the
  issued callback client ID, never the dynamic registration sentinel.
- Persist each issued client ID with its verified issuer/subject identity and
  workspace-bound registration. Reuse that ID and host ID on returning sign-in;
  reject unexpected callback client IDs or mismatched returning identities.
- Verify the ID-token signature using published JWKS and check issuer,
  audience, lifetime, nonce, and required identity claims before activation.
  Do not treat decoding JWT claims as verification.
- Require granted plan-use permission before inference. Cancellation, denial,
  partial registration, or invalid tokens must not overwrite active credentials.

### 2. Credential lifecycle

- Introduce a versioned plan-flow record, distinguishable from legacy Codex
  credentials. Preserve unrelated credential entries.
- Save registration identity, issued client ID, host identity, granted scopes,
  access/refresh/ID tokens, expiry, and provider refresh timing metadata.
- Use owner-only directories/files and atomic replacement. Never log tokens,
  authorization codes, raw token responses, or ID-token-bearing URLs.
- Refresh at the documented permitted time using the saved issued client ID,
  replacement refresh token, resource, and token endpoint. Persist rotating
  tokens, expiry, and scopes together; serialize refreshes per session.
- Concurrent callers within one process share a single pending refresh.
- Permanent refresh rejection requires reauthorization; transient networking,
  429, and 5xx errors must not be mislabeled permanent authentication failures.
- If sign-out is included, use discovery's revocation endpoint and clearly
  distinguish local sign-out from confirmed remote revocation.

### 3. Models and inference

- Fetch `GET https://api.openai.com/v1/models` with the selected account's
  token. Interpret its documented `models` catalog and model slugs rather than
  assuming the Platform API-key model-list shape.
- Validate the configured model against current account availability and give
  an actionable error. Keep model and effort settings explicit; do not silently
  switch assessment models or assume every model accepts every effort value.
- Send OAuth bearer requests only to
  `POST https://api.openai.com/v1/responses`, with `store: false`,
  `stream: true`, and the existing strict structured-output schema.
- Remove Codex-only headers, flags, account-claim extraction, and backend
  assumptions; do not interpret opaque OpenAI authentication metadata.
- Support chunk boundaries, UTF-8, terminal events, cancellation, and cleanup.
  Success requires `response.completed` and valid assessment JSON.
- Handle HTTP errors and streamed `response.failed`, `response.incomplete`,
  explicit errors, refusal, and interrupted streams without accepting partial
  output. Preserve safe error codes/status/request IDs for diagnostics.
- Specifically classify `subscription_sharing_usage_limit_exceeded` and
  `subscription_sharing_usage_unavailable`, including failures after text begins.
  Do not automatically retry paid requests or fall back to another billing path.

## Implementation slices

1. Resolve the decisions below, inspect current provider/test contracts, and run
   the standard baseline verification. Confirm the production documentation
   still matches the validated demo.
2. Add failing offline tests for dynamic registration, returning sign-in,
   identity verification, credential migration, and refresh; implement the
   production lifecycle without importing the standalone demo.
3. Add model-catalog and public Responses transport tests, then replace the
   legacy request path while preserving the provider/assessment interface.
4. Update CLI interaction, migration guidance, configuration examples, and
   provider documentation. Explain one-time fresh consent and usage settings.
5. Run required checks and an explicitly authorized live acceptance journey.
   Record evidence without credentials or candidate documents.

## Migration and rollout

- Existing `.auth.json` Codex credentials are not convertible to the new scope.
  Detect them and instruct the user to run `pnpm job-hunter auth`.
- Do not overwrite legacy credentials until the new registration has been
  validated and safely persisted. Do not automatically import the demo's
  registration or host ID.
- Stop assessment consumers during initial migration; authenticate, verify the
  chosen account/model with a small non-private request, then restart workers.
- Do not alter saved listing text, reports, review status, stage attempts, or
  queues. Retrying failed work remains an explicit user action.
- Remove legacy endpoint/client code and regression-test that it is no longer
  called. No compatibility fallback.
- Keep the demo as a diagnostic reference unless separately approved for removal.

## Verification path

- Offline tests must use fake OAuth/JWKS/model endpoints and synthetic signed
  tokens, never real credentials or paid calls.
- Cover invalid signatures/keys/algorithms, issuer/audience/nonce/expiry failures,
  denied/missing scopes, wrong/duplicate/expired callbacks, cancellation, bind
  failure, and failed sign-in preserving existing credentials.
- Cover issued-client reuse, identity matching, legacy detection,
  protected atomic writes, rotating refresh persistence, concurrent in-process refresh,
  transient refresh failures, and permanent rejection without secret leakage.
- Cover model catalog validation and unsupported configuration, request URL/body/
  headers, JSON schema preservation, stream fragmentation, late quota errors,
  incomplete/refused responses, and signal propagation.
- Run `pnpm typecheck`, `pnpm check`, and `pnpm test`.
- Run `pnpm test:queue` if delivery, retry, or worker recovery changes; run
  `pnpm test:browser` if Next.js routes/UI/SSE change. Keep those changes outside
  this slice unless a demonstrated blocker requires them.
- Live acceptance, with user approval: initial sign-in, restart and credential
  reuse, returning sign-in without registering another client, refresh, model
  selection, and a tiny structured response. Do not force or simulate quota
  exhaustion with live traffic.
- Update the holistic-assessment product spec, SECURITY and RELIABILITY docs,
  configuration/reference docs, and README as applicable. Read their governing
  guidelines first. Update ARCHITECTURE if auth/concurrency invariants change,
  and QUALITY_SCORE only if its assessment meaningfully changes.

## Risks and blockers

- Plan usage is subject to provider eligibility, preview limitations, model
  support, user-granted app limits, and consent to any credit usage.
- The demo is deliberately ephemeral and is not production OAuth code.
- Retained ID-token hints conflict with the current CLI's URL logging.
- CLI and workers can share rotating credentials. Refresh is coordinated only
  within a process, matching the existing single-user deployment. Simultaneous
  refreshes in separate processes can race and require a fresh sign-in.
- OpenAI's account/session guidance describes multiple registrations and
  cross-process refresh serialization; this intentionally narrower local
  implementation does not fulfill those portions of that guidance.
- Coordinate error types with
  `2026-11-14-llm-rate-limit-and-auth-gate.md`: replace Codex-specific findings
  for this provider with documented public-plan signals, without claiming that
  the queue gate has already been implemented.

## Decisions

- Keep one registration and the existing printed-URL sign-in workflow; never
  include an ID-token hint in the printed URL.
- Retain process-local refresh coordination rather than adding cross-process
  locking for an uncommon local-use race. Reauthenticate if that race occurs.
- Verify identity tokens as required by OpenAI. A maintained JWT library is
  justified for signature and standard claim verification rather than maintaining
  security-sensitive cryptographic parsing in this application.

## Progress log

- 2026-11-15: User confirmed the isolated sign-in/usage demo worked and requested
  a production replacement plan. Reviewed current adapter boundaries and
  OpenAI's registration, model/inference, token, and session documentation.
  No production implementation changes made.
- 2026-11-16: User chose a simple single-account implementation, printed URLs,
  and no cross-process refresh lock. Baseline `pnpm typecheck`, `pnpm check`,
  and `pnpm test` passed (516 tests). Rechecked the provider documentation;
  account selection and cross-process serialization are documented limitations.
- Added `jose` for identity-token verification and
  `test/chatgpt-plan-provider.test.mjs` for legacy credential rejection and the
  public Responses endpoint. Both new tests fail against the unchanged provider,
  as expected; implementation and full verification remain outstanding.
- Began replacing the provider. Offline signed-registration, refresh, migration,
  model-selection, and public-transport tests pass. The existing
  `test/auth.test.mjs` still assumes the Codex contract and fails or times out;
  it must be updated without losing its security coverage. Refresh timing,
  negative identity tests, documentation, and full verification are pending.
  Do not use this partially migrated provider for production assessments.
- Continued on 2026-11-16: migrated the existing OAuth and workflow fixtures to
  the plan endpoints; added negative identity, refresh timing, account reuse,
  public model catalog, late quota failure, and safe error diagnostics coverage.
  Updated migration, security, and product documentation. `pnpm typecheck`,
  `pnpm check`, and `pnpm test` passed (532 tests). Live sign-in, restart,
  real refresh, and a non-private structured response are not yet verified.
  Queue and browser behavior were not changed. The next step requires explicit
  user approval because it uses a real account and quota.
- The Compose workers service was running when checked. Do not authenticate
  against shared credentials until the user approves stopping it; restarting
  workers after sign-in can resume queued assessments.
- User approved live verification. Stopped the Compose workers service; the
  configured provider is Gemini, so live ChatGPT sign-in uses a temporary
  `MODEL_PROVIDER=chatgpt` override without changing `.env`. Awaiting browser
  consent. Ask before restarting workers because that can resume queued work.
- Live verification: user completed ChatGPT sign-in; a separate process loaded
  saved credentials, listed the account's models, and received a valid tiny
  structured response using `gpt-6-luna`. No candidate documents or listing
  text were sent. Returning sign-in and live refresh remain unverified.
  Workers remain stopped pending user approval to resume the Gemini workload.
- With user approval, restarted the Compose workers in their existing Gemini
  configuration and confirmed the service is running. Corrected the CLI's
  misleading ChatGPT success message when authenticating a different provider.
  Final `pnpm typecheck`, `pnpm check`, and `pnpm test` passed (533 tests).
- The optional isolated Redis queue suite initially exposed test fixtures
  inheriting the user's Gemini model while using a fake ChatGPT adapter. Set an
  explicit model and effort in the fixture; `pnpm test:queue` then passed all
  35 tests. Stopped the isolated test Redis service afterward and reran the
  standard verification successfully.

## Primary provider documentation

- https://developers.openai.com/siwc/token-sharing-open-source/sign-in
- https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
- https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
- https://developers.openai.com/siwc/token-sharing-open-source/token-reference
- https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
- https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
