import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SqliteStore } from '../src/infra/sqlite.ts';

const failure = {
  kind: 'search_failed',
  source: 'google',
  target: 'greenhouse',
  partial: true,
  createdAt: '2026-11-12T12:00:00.000Z',
};

test('notifications persist across connections without retaining provider errors', (t) => {
  const root = mkdtempSync('/tmp/opencode/job-notifications-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'jobs.sqlite');
  const producer = new SqliteStore(path);
  producer.addNotification(failure);
  producer.close();
  const reader = new SqliteStore(path);
  t.after(() => reader.close());
  assert.deepEqual(reader.notifications(), [
    { id: 1, ...failure, read: false },
  ]);
});

test('marking a snapshot read leaves later notifications unread', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const boundary = store.addNotification(failure);
  store.addNotification({ ...failure, target: 'ashby' });
  store.markNotificationsRead(boundary);
  assert.deepEqual(
    store.notifications().map(({ read }) => read),
    [false, true],
  );
});

test('clearing a snapshot preserves later notifications and never reuses identities', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const boundary = store.addNotification(failure);
  const later = store.addNotification({ ...failure, target: 'ashby' });
  store.clearNotifications(boundary);
  assert.deepEqual(
    store.notifications().map(({ id }) => id),
    [later],
  );
  store.clearNotifications(later);
  assert.ok(store.addNotification(failure) > later);
});

test('process heartbeats preserve liveness separately from redis readiness', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  store.recordHeartbeat('workers', 1000, true, false);
  store.recordHeartbeat('scheduler', 1500, true, true);
  assert.deepEqual(store.heartbeats(), [
    { role: 'scheduler', updatedAt: 1500, ready: true, redisReady: true },
    { role: 'workers', updatedAt: 1000, ready: true, redisReady: false },
  ]);
});

test('upgrades existing heartbeats without assuming unreported readiness', (t) => {
  const root = mkdtempSync('/tmp/opencode/job-heartbeat-migration-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'jobs.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE operational_heartbeats (
    role TEXT PRIMARY KEY, updated_at INTEGER NOT NULL,
    redis_ready INTEGER NOT NULL CHECK(redis_ready IN (0,1))
  );
  INSERT INTO operational_heartbeats VALUES ('workers', 1000, 1);`);
  db.close();
  const store = new SqliteStore(path);
  t.after(() => store.close());
  assert.deepEqual(store.heartbeats(), [
    { role: 'workers', updatedAt: 1000, ready: false, redisReady: true },
  ]);
  store.recordHeartbeat('workers', 2000, true, true);
  assert.deepEqual(store.heartbeats(), [
    { role: 'workers', updatedAt: 2000, ready: true, redisReady: true },
  ]);
});
