import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operationalHealth } from '../src/app/operational-health.ts';

test('health starts unknown and reports absent processes after the startup grace', () => {
  assert.deepEqual(operationalHealth([], 10_000, 0), {
    workers: 'unknown',
    scheduler: 'unknown',
    redis: 'unknown',
  });
  assert.deepEqual(operationalHealth([], 30_000, 0), {
    workers: 'unavailable',
    scheduler: 'unavailable',
    redis: 'unknown',
  });
});

test('redis readiness is separate from live processes and clears on recovery', () => {
  const rows = [
    { role: 'workers', updatedAt: 1000, ready: true, redisReady: false },
    { role: 'scheduler', updatedAt: 1000, ready: true, redisReady: true },
  ];
  assert.deepEqual(operationalHealth(rows, 2000, 0), {
    workers: 'ready',
    scheduler: 'ready',
    redis: 'unavailable',
  });
  assert.equal(
    operationalHealth(
      rows.map((row) => ({ ...row, redisReady: true })),
      2000,
      0,
    ).redis,
    'ready',
  );
});

test('expired heartbeats cannot keep a stopped process healthy', () => {
  const rows = [
    { role: 'workers', updatedAt: 1000, ready: true, redisReady: true },
  ];
  assert.equal(operationalHealth(rows, 31_000, 0).workers, 'unavailable');
});

test('a scheduler is not required when all discovery sources are disabled', () => {
  assert.equal(operationalHealth([], 60_000, 0, false).scheduler, 'disabled');
  assert.equal(operationalHealth([], 60_000, 0, null).scheduler, 'unknown');
});
