import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInboxHandler } from '../src/app/inbox-api.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';
import { assessment, result } from './fixtures/workflow.mjs';

function setup(t, redisHealth = async () => 'ready') {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.saveResults([result(1), result(2)]);
  store.saveListingText(1, 'Private listing text');
  store.saveAssessment(1, assessment);
  const retries = [];
  const handler = createInboxHandler({
    store,
    port: 3000,
    redisHealth,
    enqueue: async () => {},
    retry: async (stage, id) => {
      retries.push({ stage, id });
    },
  });
  return { store, retries, handler };
}

test('GET reports a Redis outage without process heartbeats', async (t) => {
  const { handler } = setup(t, async () => 'unavailable');
  const response = await handler(request('/api/inbox'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.health.redis, 'unavailable');
});

test('GET reports a working Redis connection without process heartbeats', async (t) => {
  const { handler } = setup(t, async () => 'ready');
  const body = await (await handler(request('/api/inbox'))).json();
  assert.equal(body.health.redis, 'ready');
});

test('inbox exposes paused assessment status and accepts a recovery request', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.initializeAssessmentGate('gemini', 1000);
  store.transitionAssessmentGate(
    { type: 'pause', now: 2000, error: 'Check key', resetAt: 100_000 },
    {
      baseMs: 10_000,
      maxDelayMs: 60_000,
      maxFailures: 2,
      maxMs: 90_000,
    },
  );
  const handler = createInboxHandler({
    store,
    port: 3000,
    redisHealth: async () => 'ready',
    enqueue: async () => {},
    retry: async () => {},
    resume: async () => store.requestAssessmentResume(),
  });
  const snapshot = await (await handler(request('/api/inbox'))).json();
  assert.equal(snapshot.health.assessment.state, 'paused');
  assert.equal(snapshot.health.assessment.resumeState, 'idle');
  const response = await handler(
    request('/api/inbox/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(store.assessmentGate().resumeRequested, 1);
});

test('resume rejects requests while automatic cooldown is active', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.initializeAssessmentGate('groq', 1000);
  store.transitionAssessmentGate(
    {
      type: 'rate_limit',
      now: 2000,
      classification: 'TRANSIENT',
      retryAfterMs: null,
      error: 'Rate limited',
    },
    {
      baseMs: 10_000,
      maxDelayMs: 60_000,
      maxFailures: 2,
      maxMs: 90_000,
    },
  );
  const handler = createInboxHandler({
    store,
    port: 3000,
    redisHealth: async () => 'ready',
    enqueue: async () => {},
    retry: async () => {},
    resume: async () => assert.fail('unexpected resume'),
  });
  const response = await handler(
    request('/api/inbox/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  assert.equal(response.status, 409);
});

function request(path, options = {}) {
  return new Request(`http://localhost:3000${path}`, {
    ...options,
    headers: { host: 'localhost:3000', ...options.headers },
  });
}

test('GET returns saved inbox data without listing text', async (t) => {
  const { handler } = setup(t);
  const response = await handler(request('/api/inbox'));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(
    body.listings.find((job) => job.id === 1).assessment.verdict,
    assessment.verdict,
  );
  assert.ok(!JSON.stringify(body).includes('Private listing text'));
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('GET returns only listings matching the applied filters', async (t) => {
  const { handler, store } = setup(t);
  store.setReviewStatus('2', 'hidden');
  const body = await (
    await handler(request('/api/inbox?status=hidden&q=nomatch'))
  ).json();
  assert.deepEqual(body.listings, []);
  assert.equal(body.total, 1);
});

for (const [name, query, expected] of [
  ['default active status', '', [1]],
  ['hidden status', '?status=hidden', [2]],
  ['case-insensitive search', '?q=eXaMpLe', [1]],
  ['processing search', '?q=waiting', [2]],
  ['matching recommendation', '?recommendation=Skip', [1]],
  [
    'multiple recommendations',
    '?recommendation=Apply&recommendation=Skip',
    [1],
  ],
  ['nonmatching recommendation', '?recommendation=Apply', []],
  ['matching minimum score', '?minScore=2', [1]],
  ['nonmatching minimum score', '?minScore=2.1', []],
  [
    'combined filters',
    '?status=active&recommendation=Skip&minScore=2&q=engineer',
    [1],
  ],
]) {
  test(`GET applies ${name}`, async (t) => {
    const { handler, store } = setup(t);
    if (name === 'default active status' || name === 'hidden status')
      store.setReviewStatus('2', 'hidden');
    const body = await (await handler(request(`/api/inbox${query}`))).json();
    assert.deepEqual(
      body.listings.map((item) => item.id),
      expected,
    );
  });
}

test('notification mutations operate only on the displayed snapshot', async (t) => {
  const { handler, store } = setup(t);
  const input = {
    kind: 'search_failed',
    source: 'google',
    target: 'ashby',
    partial: false,
    createdAt: '2026-11-12T12:00:00.000Z',
  };
  const boundary = store.addNotification(input);
  const snapshot = await (await handler(request('/api/inbox'))).json();
  store.addNotification(input);
  const response = await handler(
    request('/api/inbox/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ boundary }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(snapshot.notifications[0].id, boundary);
  assert.deepEqual(
    store.notifications().map((item) => item.read),
    [false, true],
  );
});

test('manual submission saves a user listing through the API', async (t) => {
  const { handler, store } = setup(t);
  const response = await handler(
    request('/api/inbox/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/job' }),
    }),
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.added, true);
  assert.equal(store.getJob(body.id).source, 'user');
});

test('status mutation persists a valid change', async (t) => {
  const { handler, store } = setup(t);
  const response = await handler(
    request('/api/inbox/status', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 1, status: 'hidden' }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(store.getJob(1).status, 'hidden');
});

test('applied status is saved and returned in the inbox', async (t) => {
  const { handler, store } = setup(t);
  const response = await handler(
    request('/api/inbox/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, status: 'applied' }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(store.getJob(1).status, 'applied');
  const body = await (
    await handler(request('/api/inbox?status=applied'))
  ).json();
  assert.equal(
    body.listings.find((job) => job.id === 1).reviewStatus,
    'applied',
  );
});

test('retry targets the failed stage, not a completed report', async (t) => {
  const { handler, store, retries } = setup(t);
  store.failStage(2, 'crawl', 'Unavailable', true);
  const response = await handler(
    request('/api/inbox/retry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 2 }),
    }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(retries, [{ stage: 'crawl', id: 2 }]);
});

test('unsafe hosts and cross-origin mutations are refused', async (t) => {
  const { handler, store } = setup(t);
  assert.equal(
    (
      await handler(
        request('/api/inbox', { headers: { host: 'attacker.example:3000' } }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await handler(
        request('/api/inbox', { headers: { host: 'localhost:3001' } }),
      )
    ).status,
    403,
  );
  const response = await handler(
    request('/api/inbox/status', {
      method: 'POST',
      headers: {
        origin: 'http://attacker.example:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 1, status: 'hidden' }),
    }),
  );
  assert.equal(response.status, 403);
  assert.equal(store.getJob(1).status, 'active');
});

test('invalid payloads and retries of completed work are rejected', async (t) => {
  const { handler, retries } = setup(t);
  const headers = { 'content-type': 'application/json' };
  assert.equal(
    (
      await handler(
        request('/api/inbox/status', { method: 'POST', headers, body: '{' }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        request('/api/inbox/status', {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: 1, status: 'bogus' }),
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        request('/api/inbox/status', {
          method: 'POST',
          headers: {},
          body: '{}',
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handler(
        request('/api/inbox/retry', {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: 1 }),
        }),
      )
    ).status,
    409,
  );
  assert.deepEqual(retries, []);
});

test('oversized mutation bodies cannot change a listing', async (t) => {
  const { handler, store } = setup(t);
  const response = await handler(
    request('/api/inbox/status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 1,
        status: 'hidden',
        padding: 'x'.repeat(16384),
      }),
    }),
  );
  assert.equal(response.status, 400);
  assert.equal(store.getJob(1).status, 'active');
});

test('retry refuses hidden jobs even when a stage failed', async (t) => {
  const { handler, store, retries } = setup(t);
  store.failStage(2, 'crawl', 'Unavailable', true);
  store.setReviewStatus('2', 'hidden');
  const response = await handler(
    request('/api/inbox/retry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 2 }),
    }),
  );
  assert.equal(response.status, 409);
  assert.deepEqual(retries, []);
});
