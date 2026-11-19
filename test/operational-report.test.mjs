import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGoogleSearch } from '../src/entrypoints/compose.ts';
import { reportDiscovery } from '../src/entrypoints/operational-report.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';
import {
  DiscoveryPartialFailure,
  discoverGoogleJobs,
} from '../src/workflow/discover.ts';

test('partial search saves its discoveries and records a safe failure notification', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const search = async () => ({
    discoveries: [
      {
        kind: 'url',
        source: 'google',
        url: 'https://example.com/job',
        query: 'test',
      },
    ],
    failures: ['secret provider error'],
  });
  await assert.rejects(
    reportDiscovery(store, 'google', 'greenhouse', search, (monitored) =>
      discoverGoogleJobs(
        store,
        monitored,
        async () => {},
        async () => {},
      ),
    ),
    DiscoveryPartialFailure,
  );
  assert.equal(store.listingIdForUrl('https://example.com/job'), 1);
  assert.equal(store.notifications()[0].partial, true);
  assert.equal(
    JSON.stringify(store.notifications()).includes('secret provider error'),
    false,
  );
});

test('notification failure preserves the original search error', async () => {
  const store = new SqliteStore(':memory:');
  store.close();
  const failure = new Error('upstream failure');
  await assert.rejects(
    reportDiscovery(
      store,
      'freehire',
      'freehire',
      async () => {
        throw failure;
      },
      (search) => search(),
    ),
    (error) => error === failure,
  );
});

test('a downstream failure is not reported as a failed search', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const failure = new Error('enqueue failed');
  await assert.rejects(
    reportDiscovery(
      store,
      'google',
      'ashby',
      async () => ({ discoveries: [], failures: [] }),
      async (search) => {
        await search();
        throw failure;
      },
    ),
    (error) => error === failure,
  );
  assert.deepEqual(store.notifications(), []);
});

test('Autom payment failures persist as health independently of notifications', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'Payment required' }, { status: 402 }),
  );
  const previous = process.env.AUTOM_API_KEY;
  process.env.AUTOM_API_KEY = 'test';
  t.after(() => {
    if (previous === undefined) delete process.env.AUTOM_API_KEY;
    else process.env.AUTOM_API_KEY = previous;
  });
  const search = createGoogleSearch(
    { enabled: true, query: 'engineer' },
    'ashby',
    store,
  );
  await assert.rejects(
    reportDiscovery(store, 'google', 'ashby', search, (s) =>
      discoverGoogleJobs(
        store,
        s,
        async () => {},
        async () => {},
      ),
    ),
    DiscoveryPartialFailure,
  );
  assert.equal(store.automPaymentRequired(), true);
  store.clearNotifications(store.notifications()[0].id);
  assert.equal(store.automPaymentRequired(), true);
});

test('older in-flight successes cannot clear a newer Autom payment failure', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const earlier = store.automPaymentGeneration();
  store.recordAutomPaymentResult('payment_required', earlier);
  store.recordAutomPaymentResult('success', earlier);
  assert.equal(store.automPaymentRequired(), true);
});

test('a later successful Autom request clears the payment alert', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.recordAutomPaymentResult(
    'payment_required',
    store.automPaymentGeneration(),
  );
  store.recordAutomPaymentResult('success', store.automPaymentGeneration());
  assert.equal(store.automPaymentRequired(), false);
});

test('a transient Autom failure does not clear the payment alert', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.recordAutomPaymentResult(
    'payment_required',
    store.automPaymentGeneration(),
  );
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('unavailable', { status: 503 }),
  );
  const previous = process.env.AUTOM_API_KEY;
  process.env.AUTOM_API_KEY = 'test';
  t.after(() => {
    if (previous === undefined) delete process.env.AUTOM_API_KEY;
    else process.env.AUTOM_API_KEY = previous;
  });
  await createGoogleSearch(
    { enabled: true, query: 'engineer' },
    'ashby',
    store,
  )();
  assert.equal(store.automPaymentRequired(), true);
});

test('a valid Autom response clears the persisted payment alert', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.recordAutomPaymentResult(
    'payment_required',
    store.automPaymentGeneration(),
  );
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const previous = process.env.AUTOM_API_KEY;
  process.env.AUTOM_API_KEY = 'test';
  t.after(() => {
    if (previous === undefined) delete process.env.AUTOM_API_KEY;
    else process.env.AUTOM_API_KEY = previous;
  });
  await createGoogleSearch(
    { enabled: true, query: 'engineer' },
    'ashby',
    store,
  )();
  assert.equal(store.automPaymentRequired(), false);
});
