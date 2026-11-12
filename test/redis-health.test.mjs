import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { checkRedisHealth } from '../src/infra/redis-health.ts';
import { redisServer } from './fixtures/redis-server.mjs';

async function serverFor(t, onData) {
  const server = createServer((socket) => {
    socket.on('data', () => onData(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `redis://127.0.0.1:${server.address().port}`;
}

test('Redis health accepts a PONG from the configured server', async (t) => {
  const { url } = await redisServer(t);
  assert.equal(await checkRedisHealth(url), 'ready');
});

test('Redis health rejects a server that does not answer', async (t) => {
  const url = await serverFor(t, () => {});
  assert.equal(await checkRedisHealth(url, 50), 'unavailable');
});

test('Redis health rejects an invalid connection URL', async () => {
  assert.equal(await checkRedisHealth('not-a-url'), 'unavailable');
});
