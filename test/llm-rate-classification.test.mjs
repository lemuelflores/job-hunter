import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequest as createChatgptRequest } from '../src/integrations/llm/chatgpt/request.ts';
import {
  classifyRateLimit,
  readErrorBody,
  retryAfterMs,
} from '../src/integrations/llm/classify.ts';
import { createRequest as createGeminiRequest } from '../src/integrations/llm/gemini/request.ts';
import { createRequest as createGroqRequest } from '../src/integrations/llm/groq/request.ts';
import {
  AuthenticationError,
  RateLimitError,
} from '../src/integrations/llm/types.ts';

test('malformed and oversized provider error bodies remain unknown without exposing text', async () => {
  for (const text of ['', 'not json', 'x'.repeat(65_537)]) {
    const body = await readErrorBody(new Response(text));
    assert.equal(body, null);
    assert.equal(classifyRateLimit('chatgpt', new Headers(), body), 'UNKNOWN');
  }
});

test('known provider signals distinguish daily, per-minute and ambiguous quotas', () => {
  assert.equal(
    classifyRateLimit(
      'groq',
      new Headers({ 'x-ratelimit-remaining-tokens': '0' }),
      null,
    ),
    'TRANSIENT',
  );
  assert.equal(classifyRateLimit('groq', new Headers(), null), 'UNKNOWN');
  assert.equal(
    classifyRateLimit('gemini', new Headers(), {
      error: { details: [{ violations: [{ quotaId: 'TokensPerMinute' }] }] },
    }),
    'TRANSIENT',
  );
  assert.equal(
    classifyRateLimit('gemini', new Headers(), {
      error: { status: 'RESOURCE_EXHAUSTED' },
    }),
    'UNKNOWN',
  );
});

test('ChatGPT plan usage exhaustion is a hard limit', () => {
  assert.equal(
    classifyRateLimit('chatgpt', new Headers(), {
      error: { code: 'subscription_sharing_usage_limit_exceeded' },
    }),
    'HARD_LIMIT',
  );
});

test('ChatGPT hard quota overrides a transient rate-limit type', () => {
  assert.equal(
    classifyRateLimit('chatgpt', new Headers(), {
      error: { type: 'rate_limit_error', code: 'project_spend_limit_exceeded' },
    }),
    'HARD_LIMIT',
  );
});

test('Groq composite reset duration is honored', () => {
  assert.equal(
    retryAfterMs(
      'groq',
      new Headers({
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '1h2m3.5s',
      }),
      null,
      1000,
    ),
    3_723_500,
  );
});

test('Gemini daily quota takes precedence over minute quota', () => {
  assert.equal(
    classifyRateLimit('gemini', new Headers(), {
      error: {
        details: [
          {
            violations: [
              { quotaId: 'RequestsPerMinute' },
              { quotaId: 'RequestsPerDay' },
            ],
          },
        ],
      },
    }),
    'HARD_LIMIT',
  );
});

test('Groq daily request exhaustion is a hard limit', () => {
  assert.equal(
    classifyRateLimit(
      'groq',
      new Headers({ 'x-ratelimit-remaining-requests': '0' }),
      null,
    ),
    'HARD_LIMIT',
  );
});

test('ambiguous quota is unknown and the latest retry hint wins', () => {
  const headers = new Headers({ 'retry-after': '5' });
  const body = { error: { details: [{ retryDelay: '12s' }] } };
  assert.equal(classifyRateLimit('gemini', headers, body), 'UNKNOWN');
  assert.equal(retryAfterMs('gemini', headers, body, 1_000), 12_000);
});

test('ChatGPT retry hints choose the latest valid delay and reject out-of-range dates', () => {
  const headers = new Headers({ 'retry-after': '5' });
  assert.equal(
    retryAfterMs(
      'chatgpt',
      headers,
      { error: { message: 'Please try again in 12.5s' } },
      1000,
    ),
    12_500,
  );
  assert.equal(
    retryAfterMs(
      'chatgpt',
      new Headers({ 'retry-after': '999999999999999999999' }),
      null,
      1000,
    ),
    null,
  );
});

test('Gemini quota response preserves the classification and server delay', async () => {
  const request = createGeminiRequest({
    apiKey: 'test',
    fetch: async () =>
      Response.json(
        {
          error: { details: [{ violations: [{ quotaId: 'RequestsPerDay' }] }] },
        },
        { status: 429, headers: { 'retry-after': '120' } },
      ),
  });
  await assert.rejects(request({}, '', '', '', {}), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.classification, 'HARD_LIMIT');
    assert.equal(error.retryAfterMs, 120_000);
    return true;
  });
});

test('Groq blocked API access is an authentication gate failure', async () => {
  const request = createGroqRequest({
    apiKey: 'test',
    fetch: async () =>
      Response.json({ error: { code: 'blocked_api_access' } }, { status: 400 }),
  });
  await assert.rejects(request({}, '', '', '', {}), AuthenticationError);
});

for (const [name, status, error] of [
  [
    'invalid API key',
    400,
    { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
  ],
  ['billing prerequisite', 400, { status: 'FAILED_PRECONDITION' }],
  ['payment required', 402, { status: 'RESOURCE_EXHAUSTED' }],
]) {
  test(`Gemini ${name} pauses assessments`, async () => {
    const request = createGeminiRequest({
      apiKey: 'test',
      fetch: async () => Response.json({ error }, { status }),
    });
    await assert.rejects(request({}, '', '', '', {}), AuthenticationError);
  });
}

test('ChatGPT model catalog rate limits preserve retry hints', async () => {
  const request = createChatgptRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test' }),
    fetch: async () =>
      new Response('', { status: 429, headers: { 'retry-after': '42' } }),
  });
  await assert.rejects(request({}, '', '', '', {}), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.retryAfterMs, 42_000);
    return true;
  });
});

test('ChatGPT streaming plan limits stop the provider gate', async () => {
  const request = createChatgptRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test' }),
    fetch: async (url) =>
      url.endsWith('/models')
        ? Response.json({
            models: [{ slug: 'gpt-6-luna', visibility: 'list' }],
          })
        : new Response(
            `data: ${JSON.stringify({
              type: 'response.failed',
              response: {
                error: { code: 'subscription_sharing_usage_limit_exceeded' },
              },
            })}\n\n`,
          ),
  });
  await assert.rejects(request({}, '', '', '', {}), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.classification, 'HARD_LIMIT');
    return true;
  });
});

test('ChatGPT direct streaming error objects stop the provider gate', async () => {
  const request = createChatgptRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test' }),
    fetch: async (url) =>
      url.endsWith('/models')
        ? Response.json({
            models: [{ slug: 'gpt-6-luna', visibility: 'list' }],
          })
        : new Response(
            `data: ${JSON.stringify({
              type: 'error',
              error: { code: 'subscription_sharing_usage_limit_exceeded' },
            })}\n\n`,
          ),
  });
  await assert.rejects(request({}, '', '', '', {}), RateLimitError);
});
