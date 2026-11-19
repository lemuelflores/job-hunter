import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createInboxHandler } from '../src/app/inbox-api.ts';
import { InboxStreamHub } from '../src/app/inbox-stream.ts';
import { formatCursor } from '../src/app/operational-contract.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';
import { assessment, result } from './fixtures/workflow.mjs';

const decoder = new TextDecoder();

function createReader(response) {
  const reader = response.body.getReader();
  let buffer = '';
  return {
    async nextFrame() {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (frame.startsWith(':')) return { kind: 'comment', text: frame };
          const lines = frame.split('\n');
          const id = lines
            .find((line) => line.startsWith('id: '))
            ?.slice(4)
            .trim();
          const data = lines
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice(6))
            .join('\n');
          return { kind: 'event', id, message: JSON.parse(data) };
        }
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel();
    },
  };
}

function request(path, options = {}) {
  return new Request(`http://localhost:3000${path}`, {
    ...options,
    headers: { host: 'localhost:3000', ...options.headers },
  });
}

test('Autom payment state is delivered live and clears after a later successful request', async (t) => {
  const store = new SqliteStore(':memory:');
  const hub = new InboxStreamHub({
    openStore: () => store,
    closeStoreOnIdle: false,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    store.close();
  });
  const handler = createInboxHandler({
    store,
    port: 3000,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    streamHub: hub,
    enqueue: async () => {},
    retry: async () => {},
  });
  const stream = createReader(await handler(request('/api/inbox/stream')));
  assert.equal(
    (await stream.nextFrame()).message.health.automPaymentRequired,
    false,
  );
  store.recordAutomPaymentResult(
    'payment_required',
    store.automPaymentGeneration(),
  );
  hub.pollOnce();
  assert.equal(
    (await stream.nextFrame()).message.health.automPaymentRequired,
    true,
  );
  store.recordAutomPaymentResult('success', store.automPaymentGeneration());
  hub.pollOnce();
  assert.equal(
    (await stream.nextFrame()).message.health.automPaymentRequired,
    false,
  );
  await stream.cancel();
});

test('stream catches up changes committed during initial snapshot and delivers live updates', async (t) => {
  const root = mkdtempSync('/tmp/opencode/job-stream-catchup-');
  const dbPath = join(root, 'jobs.sqlite');
  const writer = new SqliteStore(dbPath);
  const webStore = new SqliteStore(dbPath);
  writer.saveResults([result(1), result(2)]);

  const hub = new InboxStreamHub({
    openStore: () => new SqliteStore(dbPath),
    closeStoreOnIdle: true,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    coalesceMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    webStore.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });

  const handler = createInboxHandler({
    store: webStore,
    port: 3000,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    streamHub: hub,
    enqueue: async () => {},
    retry: async () => {},
  });

  // 1. Client loads initial snapshot.
  const snapshot = await (await handler(request('/api/inbox'))).json();
  assert.equal(snapshot.listings.length, 2);

  // 2. Concurrent worker commits changes before the client opens the SSE stream.
  writer.saveListingText(1, 'Private job text');
  writer.saveAssessment(1, assessment);
  writer.saveResults([result(3)]);

  // 3. Client opens the SSE stream with the snapshot cursor.
  const controller = new AbortController();
  const streamRes = await handler(
    request(`/api/inbox/stream?cursor=${formatCursor(snapshot.cursor)}`, {
      signal: controller.signal,
    }),
  );
  assert.equal(streamRes.status, 200);
  const stream = createReader(streamRes);

  const firstCatchUp = await stream.nextFrame();
  assert.equal(firstCatchUp.message.type, 'listing');
  assert.equal(firstCatchUp.message.listing.id, 1);
  assert.equal(firstCatchUp.message.listing.processing, 'complete');

  const secondCatchUp = await stream.nextFrame();
  assert.equal(secondCatchUp.message.type, 'listing');
  assert.equal(secondCatchUp.message.listing.id, 3);
  assert.equal(secondCatchUp.message.totals.active, 3);

  const ready = await stream.nextFrame();
  assert.equal(ready.message.type, 'ready');
  assert.equal(ready.message.totals.active, 3);

  // 4. External worker commits a status change without notifying the web process in-memory.
  writer.setReviewStatus('2', 'stale');
  hub.pollOnce();

  const liveUpdate = await stream.nextFrame();
  assert.equal(liveUpdate.message.type, 'listing');
  assert.equal(liveUpdate.message.listing.id, 2);
  assert.equal(liveUpdate.message.listing.reviewStatus, 'stale');
  assert.equal(liveUpdate.message.totals.active, 2);
  assert.equal(liveUpdate.message.totals.stale, 1);

  controller.abort();
  await stream.cancel();
  assert.equal(hub.activeCount, 0);
  assert.equal(hub.isObserving, false);
});

test('missing cursor, mismatched epoch, or database reset emits reset event', async (t) => {
  const root = mkdtempSync('/tmp/opencode/job-stream-reset-');
  const dbPath = join(root, 'jobs.sqlite');
  const store = new SqliteStore(dbPath);
  store.saveResults([result(1)]);
  const hub = new InboxStreamHub({
    openStore: () => store,
    closeStoreOnIdle: false,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Missing cursor yields reset.
  const firstStream = createReader(await hub.subscribe(null));
  const firstEvent = await firstStream.nextFrame();
  assert.equal(firstEvent.message.type, 'reset');
  await firstStream.cancel();

  // Mismatched epoch yields reset.
  const secondStream = createReader(
    await hub.subscribe({ epoch: 'wrong-epoch', revision: 1 }),
  );
  const secondEvent = await secondStream.nextFrame();
  assert.equal(secondEvent.message.type, 'reset');

  // Database epoch rotation while connected emits a reset event on poll.
  const raw = new DatabaseSync(dbPath, { timeout: 5000 });
  raw.exec(
    "UPDATE inbox_revision_state SET epoch='rotated-epoch', revision=1 WHERE singleton=1",
  );
  raw.close();

  hub.pollOnce();
  const rotatedEvent = await secondStream.nextFrame();
  assert.equal(rotatedEvent.message.type, 'reset');
  assert.equal(rotatedEvent.message.cursor.epoch, 'rotated-epoch');
  await secondStream.cancel();
});

test('multiple tabs share one observer store, coalesce burst writes, and clean up when idle', async (t) => {
  const root = mkdtempSync('/tmp/opencode/job-stream-shared-');
  const dbPath = join(root, 'jobs.sqlite');
  const writer = new SqliteStore(dbPath);
  writer.saveResults([result(1)]);
  const initialCursor = writer.inboxState();

  let openedStores = 0;
  const hub = new InboxStreamHub({
    openStore: () => {
      openedStores += 1;
      return new SqliteStore(dbPath);
    },
    closeStoreOnIdle: true,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });

  const tab1 = createReader(await hub.subscribe(initialCursor));
  const tab2 = createReader(await hub.subscribe(initialCursor));
  assert.equal(openedStores, 1);
  assert.equal(hub.activeCount, 2);

  assert.equal((await tab1.nextFrame()).message.type, 'ready');
  assert.equal((await tab2.nextFrame()).message.type, 'ready');

  // Burst writes to the same listing before pollOnce coalesce to the latest state.
  writer.saveListingText(1, 'Burst text', null, {
    company: 'Burst Co',
    title: 'Burst Role',
  });
  writer.saveAssessment(1, assessment);
  const latestRevision = writer.inboxState().revision;

  hub.pollOnce();
  const event1 = await tab1.nextFrame();
  const event2 = await tab2.nextFrame();
  assert.equal(event1.message.type, 'listing');
  assert.equal(event1.message.listing.revision, latestRevision);
  assert.equal(event1.message.listing.processing, 'complete');
  assert.equal(event1.message.listing.company, 'Burst Co');
  assert.deepEqual(event2.message, event1.message);

  await tab1.cancel();
  assert.equal(hub.activeCount, 1);
  await tab2.cancel();
  assert.equal(hub.activeCount, 0);
  assert.equal(hub.isObserving, false);
});

test('slow clients exceeding buffer bounds are disconnected without blocking active clients', async (t) => {
  const store = new SqliteStore(':memory:');
  store.saveResults([result(1)]);
  const initialCursor = store.inboxState();

  const hub = new InboxStreamHub({
    openStore: () => store,
    closeStoreOnIdle: false,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
    maxBufferedEvents: 2,
  });
  t.after(() => {
    hub.close();
    store.close();
  });

  const slowResponse = await hub.subscribe(initialCursor);
  const fastStream = createReader(await hub.subscribe(initialCursor));

  // Fast client drains its ready frame; slow client never reads after connecting.
  assert.equal((await fastStream.nextFrame()).message.type, 'ready');
  assert.equal(hub.activeCount, 2);

  for (const id of [2, 3, 4]) {
    store.saveResults([result(id)]);
    hub.pollOnce();
    const fastEvent = await fastStream.nextFrame();
    assert.equal(fastEvent.message.type, 'listing');
    assert.equal(fastEvent.message.listing.id, id);
  }

  // Slow client exceeded maxBufferedEvents (ready + 2 listing events) and was disconnected.
  assert.equal(hub.activeCount, 1);
  const slowStream = createReader(slowResponse);
  assert.equal(await slowStream.nextFrame(), null);

  await fastStream.cancel();
});

test('unavailable SQLite fails stream connection and stops heartbeats on active streams', async (t) => {
  const store = new SqliteStore(':memory:');
  store.saveResults([result(1)]);
  const cursor = store.inboxState();

  let storeHealthy = true;
  const hub = new InboxStreamHub({
    openStore: () => {
      if (!storeHealthy) throw new Error('SQLite unavailable');
      return store;
    },
    closeStoreOnIdle: false,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => hub.close());

  const stream = createReader(await hub.subscribe(cursor));
  assert.equal((await stream.nextFrame()).message.type, 'ready');

  hub.sendHeartbeat();
  const heartbeat = await stream.nextFrame();
  assert.equal(heartbeat.kind, 'comment');

  // Close the underlying SQLite connection to simulate database unavailability.
  store.close();
  storeHealthy = false;
  hub.sendHeartbeat();
  assert.equal(await stream.nextFrame(), null);
  assert.equal(hub.activeCount, 0);

  const failedRes = await hub.subscribe(cursor);
  assert.equal(failedRes.status, 503);
});

test('stream delivers notification and health transitions as they occur', async (t) => {
  const store = new SqliteStore(':memory:');
  const now = 10_000;
  let redisState = 'ready';
  store.recordHeartbeat('workers', now, true, true);
  store.recordHeartbeat('scheduler', now, true, true);
  const cursor = store.inboxState();

  const hub = new InboxStreamHub({
    openStore: () => store,
    closeStoreOnIdle: false,
    redisHealth: async () => redisState,
    schedulerExpected: async () => true,
    now: () => now,
    startedAt: 0,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    store.close();
  });

  const stream = createReader(await hub.subscribe(cursor));
  const ready = await stream.nextFrame();
  assert.equal(ready.message.type, 'ready');
  assert.deepEqual(ready.message.health, {
    workers: 'ready',
    scheduler: 'ready',
    redis: 'ready',
    automPaymentRequired: false,
    assessment: null,
  });

  const noteId = store.addNotification({
    kind: 'search_failed',
    source: 'google',
    target: 'ashby',
    partial: true,
    createdAt: '2026-11-12T12:00:00.000Z',
  });
  hub.pollOnce();
  const noteEvent = await stream.nextFrame();
  assert.equal(noteEvent.message.type, 'notifications');
  assert.equal(noteEvent.message.notifications.length, 1);
  assert.equal(noteEvent.message.notifications[0].id, noteId);

  // Redis outage transitions health and emits a health message.
  redisState = 'unavailable';
  await hub.refreshHealth();
  const outageEvent = await stream.nextFrame();
  assert.equal(outageEvent.message.type, 'health');
  assert.equal(outageEvent.message.health.redis, 'unavailable');

  // Repeating refreshHealth without a state change does not emit duplicate health messages.
  await hub.refreshHealth();
  redisState = 'ready';
  await hub.refreshHealth();
  const recoveryEvent = await stream.nextFrame();
  assert.equal(recoveryEvent.message.type, 'health');
  assert.equal(recoveryEvent.message.health.redis, 'ready');

  await stream.cancel();
});

test('stream delivers assessment pause, armed, probing and recovery states', async (t) => {
  const store = new SqliteStore(':memory:');
  const now = 10_000;
  const policy = {
    baseMs: 10_000,
    maxDelayMs: 60_000,
    maxFailures: 2,
    maxMs: 90_000,
  };
  store.initializeAssessmentGate('chatgpt', now);
  const hub = new InboxStreamHub({
    openStore: () => store,
    closeStoreOnIdle: false,
    redisHealth: async () => 'ready',
    schedulerExpected: async () => false,
    now: () => now,
    pollIntervalMs: 0,
    healthIntervalMs: 0,
    heartbeatIntervalMs: 0,
  });
  t.after(() => {
    hub.close();
    store.close();
  });
  const stream = createReader(await hub.subscribe(store.inboxState()));
  assert.equal(
    (await stream.nextFrame()).message.health.assessment.state,
    'running',
  );

  store.transitionAssessmentGate(
    { type: 'pause', now, error: 'Sign in again', resetAt: now + 60_000 },
    policy,
  );
  hub.pollOnce();
  let event = await stream.nextFrame();
  assert.equal(event.message.health.assessment.state, 'paused');
  assert.equal(event.message.health.assessment.resumeState, 'idle');
  assert.equal(
    event.message.health.assessment.resetAt,
    new Date(now + 60_000).toISOString(),
  );

  store.requestAssessmentResume();
  hub.pollOnce();
  event = await stream.nextFrame();
  assert.equal(event.message.health.assessment.resumeState, 'waiting_for_job');

  assert.equal(
    store.acquireAssessmentSlot('chatgpt', now, 'probe').action,
    'run_probe',
  );
  hub.pollOnce();
  event = await stream.nextFrame();
  assert.equal(event.message.health.assessment.resumeState, 'probing');

  assert.equal(
    store.finishAssessmentProbe(
      'probe',
      now + 1,
      { type: 'success', now: now + 1 },
      policy,
    ),
    true,
  );
  hub.pollOnce();
  event = await stream.nextFrame();
  assert.equal(event.message.health.assessment.state, 'running');
  await stream.cancel();
});
