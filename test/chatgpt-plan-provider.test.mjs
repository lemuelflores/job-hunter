import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getCredentials } from '../src/integrations/llm/chatgpt/auth.ts';
import { createRequest } from '../src/integrations/llm/chatgpt/request.ts';
import {
  AuthenticationError,
  RateLimitError,
} from '../src/integrations/llm/types.ts';

test('legacy Codex credentials require a fresh login without being overwritten', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'job-hunter-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authPath = join(root, 'auth.json');
  const original = JSON.stringify({
    openai: { type: 'oauth', access: 'old', refresh: 'old', expires: 1 },
  });
  await writeFile(authPath, original);
  await assert.rejects(
    getCredentials({
      authPath,
      fetch: async () =>
        assert.fail('legacy credentials must not be refreshed'),
    }),
    (error) =>
      error instanceof AuthenticationError &&
      /job-hunter auth/.test(error.message),
  );
  assert.equal(await readFile(authPath, 'utf8'), original);
});

test('assessment uses the public Responses endpoint with a plan token', async () => {
  const request = createRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test-token' }),
    fetch: async (url, init) => {
      if (url === 'https://api.openai.com/v1/models') {
        assert.equal(init.headers.Authorization, 'Bearer test-token');
        return Response.json({
          models: [{ slug: 'gpt-6-luna', visibility: 'list' }],
        });
      }
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(init.headers.Authorization, 'Bearer test-token');
      assert.equal(init.headers['ChatGPT-Account-Id'], undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.text.format.strict, true);
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"{}"}\n\ndata: {"type":"response.completed"}\n\n',
      );
    },
  });
  assert.equal(await request({}, 'instructions', 'input', 'test', {}), '{}');
});

test('rejects a model unavailable to the signed-in account before inference', async () => {
  const request = createRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test-token' }),
    fetch: async (url) => {
      assert.equal(url, 'https://api.openai.com/v1/models');
      return Response.json({
        models: [{ slug: 'available', visibility: 'list' }],
      });
    },
  });
  await assert.rejects(
    request({ model: 'unavailable' }, 'instructions', 'input', 'test', {}),
    /unavailable.*available/,
  );
});

test('rejects quota failure after partial response text', async () => {
  const request = createRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test-token' }),
    fetch: async (url) => {
      if (url.endsWith('/models'))
        return Response.json({
          models: [{ slug: 'gpt-6-luna', visibility: 'list' }],
        });
      return new Response(
        [
          { type: 'response.output_text.delta', delta: '{"partial":' },
          {
            type: 'response.failed',
            response: {
              error: { code: 'subscription_sharing_usage_limit_exceeded' },
            },
          },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(''),
      );
    },
  });
  await assert.rejects(
    request({}, 'instructions', 'input', 'test', {}),
    RateLimitError,
  );
});

test('reports a safe quota error code and request ID without leaking the response body', async () => {
  const request = createRequest({
    getCredentials: async () => ({ type: 'oauth', access: 'test-token' }),
    fetch: async (url) => {
      if (url.endsWith('/models'))
        return Response.json({
          models: [{ slug: 'gpt-6-luna', visibility: 'list' }],
        });
      return Response.json(
        {
          error: {
            code: 'subscription_sharing_usage_limit_exceeded',
            message: 'private-secret',
          },
        },
        { status: 429, headers: { 'x-request-id': 'req_123' } },
      );
    },
  });
  await assert.rejects(
    request({}, 'instructions', 'input', 'test', {}),
    (error) =>
      error instanceof RateLimitError &&
      error.message.includes('subscription_sharing_usage_limit_exceeded') &&
      error.message.includes('req_123') &&
      !error.message.includes('private-secret'),
  );
});
