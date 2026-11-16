import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ReviewQueues } from '../../../../infra/bullmq.ts';
import { checkRedisHealth } from '../../../../infra/redis-health.ts';
import { SqliteStore } from '../../../../infra/sqlite.ts';
import { createInboxHandler, requestStreamCursor } from '../../../inbox-api.ts';
import { InboxStreamHub } from '../../../inbox-stream.ts';
import { validLocalHost, webPort } from '../../../local-access.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const streamHubs = new Map<string, InboxStreamHub>();
let shutdownRegistered = false;
let shuttingDown = false;

function ensureShutdownHook(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  const closeAll = () => {
    shuttingDown = true;
    for (const hub of streamHubs.values()) hub.close();
    streamHubs.clear();
  };
  process.once('SIGTERM', closeAll);
  process.once('SIGINT', closeAll);
}

async function schedulerExpected(): Promise<boolean> {
  const url = pathToFileURL(resolve('src/infra/config.ts')).href;
  const { loadProfile } = await import(/* turbopackIgnore: true */ url);
  const profile = await loadProfile();
  return profile.google.enabled || profile.freehire.enabled;
}

function getStreamHub(dbPath: string): InboxStreamHub {
  ensureShutdownHook();
  const existing = streamHubs.get(dbPath);
  if (existing) return existing;
  const hub = new InboxStreamHub({
    openStore: () => new SqliteStore(dbPath),
    closeStoreOnIdle: true,
    redisHealth: checkRedisHealth,
    schedulerExpected,
  });
  streamHubs.set(dbPath, hub);
  return hub;
}

async function handle(request: Request): Promise<Response> {
  if (shuttingDown) {
    return new Response(null, {
      status: 503,
      headers: { connection: 'close', 'cache-control': 'no-store' },
    });
  }
  const port = webPort();
  if (!validLocalHost(request.headers.get('host'), port))
    return Response.json({ error: 'Host is not allowed' }, { status: 403 });
  const dbPath = resolve(
    /* turbopackIgnore: true */ process.env.JOB_HUNTER_DB_PATH ?? 'jobs.sqlite',
  );
  const streamHub = getStreamHub(dbPath);
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/api/inbox/stream') {
    return streamHub.subscribe(requestStreamCursor(request), request.signal);
  }
  const store = new SqliteStore(dbPath);
  try {
    return await createInboxHandler({
      store,
      port,
      redisHealth: checkRedisHealth,
      schedulerExpected,
      streamHub,
      resume: async () => {
        const queues = new ReviewQueues();
        try {
          await queues.resumeAssessment(store);
        } finally {
          await queues.close();
        }
      },
      enqueue: async (stage, id) => {
        const queues = new ReviewQueues();
        try {
          await queues.enqueue(stage, id);
        } finally {
          await queues.close();
        }
      },
      retry: async (stage, id) => {
        const queues = new ReviewQueues();
        try {
          await queues.retry(store, stage, id);
        } finally {
          await queues.close();
        }
      },
    })(request);
  } finally {
    store.close();
  }
}

export const GET = handle;
export const POST = handle;
