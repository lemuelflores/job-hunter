import assert from 'node:assert/strict';
import { test } from 'node:test';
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
