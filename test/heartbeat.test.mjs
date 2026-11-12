import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startHeartbeat } from '../src/entrypoints/heartbeat.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';

test('heartbeats continue during Redis loss and report recovery without claiming readiness', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const client = { status: 'ready' };
  let recorded = Promise.withResolvers();
  const writer = {
    recordHeartbeat(...args) {
      store.recordHeartbeat(...args);
      recorded.resolve();
    },
  };
  const settled = async () => {
    await recorded.promise;
    await new Promise(setImmediate);
  };
  const stop = startHeartbeat(
    'workers',
    async () => writer,
    [Promise.resolve(client)],
    () => true,
  );
  t.after(stop);
  await settled();
  assert.equal(store.heartbeats()[0].redisReady, true);
  client.status = 'reconnecting';
  recorded = Promise.withResolvers();
  t.mock.timers.tick(10_000);
  await settled();
  assert.deepEqual(store.heartbeats()[0], {
    role: 'workers',
    updatedAt: 11_000,
    ready: true,
    redisReady: false,
  });
  client.status = 'ready';
  recorded = Promise.withResolvers();
  t.mock.timers.tick(10_000);
  await settled();
  assert.equal(store.heartbeats()[0].redisReady, true);
});

test('initial Redis connection readiness is reported without waiting for another interval', async (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const client = Promise.withResolvers();
  let recorded = Promise.withResolvers();
  const writer = {
    recordHeartbeat(...args) {
      store.recordHeartbeat(...args);
      recorded.resolve();
    },
  };
  const stop = startHeartbeat(
    'scheduler',
    async () => writer,
    [client.promise],
    () => true,
  );
  t.after(stop);
  await recorded.promise;
  assert.equal(store.heartbeats()[0].redisReady, false);
  recorded = Promise.withResolvers();
  client.resolve({ status: 'ready' });
  await recorded.promise;
  assert.equal(store.heartbeats()[0].redisReady, true);
});
