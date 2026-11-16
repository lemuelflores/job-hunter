import * as v from 'valibot';
import { REVIEW_STATUSES } from '../core/listing.ts';
import type { Stage } from '../core/stages.ts';
import type { SqliteStore } from '../infra/sqlite.ts';
import {
  addManualListing,
  InvalidListingUrl,
} from '../workflow/add-manual-listing.ts';
import {
  evaluateOperationalHealth,
  InboxStreamHub,
  type InboxStreamOptions,
} from './inbox-stream.ts';
import { validLocalHost } from './local-access.ts';
import { type InboxCursor, parseCursor } from './operational-contract.ts';
import { filteredInbox, getReviewListing } from './review-data.ts';

const startedAt = Date.now();

const id = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);
const statusBody = v.strictObject({ id, status: v.picklist(REVIEW_STATUSES) });
const retryBody = v.strictObject({ id });
const maxBody = 16 * 1024;

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
}

function isJson(request: Request): boolean {
  const type = request.headers.get('content-type');
  return type?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function isNotificationMutation(path: string): boolean {
  return (
    path === '/api/inbox/notifications/read' ||
    path === '/api/inbox/notifications/clear'
  );
}

async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Invalid request');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBody) {
      await reader.cancel();
      throw new Error('Request too large');
    }
    chunks.push(chunk.value);
  }
  const bytes = Buffer.concat(chunks);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export interface InboxDependencies {
  store: SqliteStore;
  port: number;
  retry(stage: Stage, id: number): Promise<void>;
  enqueue(stage: Stage, id: number): Promise<void>;
  resume?(): Promise<void>;
  schedulerExpected?(): Promise<boolean>;
  redisHealth(): Promise<'ready' | 'unavailable'>;
  streamHub?: InboxStreamHub;
  streamOptions?: Partial<
    Pick<
      InboxStreamOptions,
      | 'now'
      | 'startedAt'
      | 'pollIntervalMs'
      | 'coalesceMs'
      | 'healthIntervalMs'
      | 'heartbeatIntervalMs'
      | 'maxBufferedEvents'
    >
  >;
}

function currentCursor(store: SqliteStore): InboxCursor {
  const state = store.inboxState();
  return { epoch: state.epoch, revision: state.revision };
}

function updateStatus(
  store: SqliteStore,
  hub: InboxStreamHub,
  body: unknown,
): Response {
  const parsed = v.safeParse(statusBody, body);
  if (!parsed.success) return json({ error: 'Invalid request payload' }, 400);
  if (!store.setReviewStatus(String(parsed.output.id), parsed.output.status))
    return json({ error: 'Job not found' }, 404);
  const snapshot = store.readSnapshot(() => ({
    listing: getReviewListing(store, parsed.output.id),
    totals: store.statusCounts(),
    cursor: currentCursor(store),
  }));
  hub.notify();
  return json({ ok: true, ...snapshot });
}

async function retryJob(
  { store, retry }: InboxDependencies,
  hub: InboxStreamHub,
  body: unknown,
): Promise<Response> {
  const parsed = v.safeParse(retryBody, body);
  if (!parsed.success) return json({ error: 'Invalid request payload' }, 400);
  const job = store.getJob(parsed.output.id);
  if (!job) return json({ error: 'Job not found' }, 404);
  if (job.status !== 'active') return json({ error: 'Job is not active' }, 409);
  const failed = store
    .stages(job.id)
    .find(
      (stage) =>
        (stage.stage === 'crawl' || stage.stage === 'assessment') &&
        stage.state === 'failed',
    );
  if (!failed || (failed.stage !== 'crawl' && failed.stage !== 'assessment'))
    return json({ error: 'No failed stage to retry' }, 409);
  try {
    await retry(failed.stage, job.id);
  } catch {
    return json({ error: 'Retry could not be queued' }, 503);
  }
  const snapshot = store.readSnapshot(() => ({
    listing: getReviewListing(store, job.id),
    totals: store.statusCounts(),
    cursor: currentCursor(store),
  }));
  hub.notify();
  return json({ ok: true, ...snapshot });
}

function updateNotifications(
  store: SqliteStore,
  hub: InboxStreamHub,
  path: string,
  body: unknown,
): Response {
  const parsed = v.safeParse(
    v.strictObject({
      boundary: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    }),
    body,
  );
  if (!parsed.success) return json({ error: 'Invalid request payload' }, 400);
  if (path.endsWith('/read'))
    store.markNotificationsRead(parsed.output.boundary);
  else store.clearNotifications(parsed.output.boundary);
  const snapshot = store.readSnapshot(() => ({
    notifications: store.notifications(),
    cursor: currentCursor(store),
  }));
  hub.notify();
  return json({ ok: true, ...snapshot });
}

async function resumeAssessment(
  deps: InboxDependencies,
  hub: InboxStreamHub,
  body: unknown,
): Promise<Response> {
  if (!v.safeParse(v.strictObject({}), body).success)
    return json({ error: 'Invalid request payload' }, 400);
  if (deps.store.findAssessmentGate()?.state === 'cooling_down')
    return json(
      { error: 'Assessment cooldown is active; automatic probe scheduled' },
      409,
    );
  try {
    if (!deps.resume) throw new Error('Resume unavailable');
    await deps.resume();
    hub.notify();
    return json({ ok: true });
  } catch {
    return json({ error: 'Assessment recovery could not be started' }, 503);
  }
}

async function mutation(
  request: Request,
  path: string,
  deps: InboxDependencies,
  hub: InboxStreamHub,
): Promise<Response> {
  const host = request.headers.get('host');
  const origin = request.headers.get('origin');
  if (origin && origin !== `http://${host}`)
    return json({ error: 'Origin is not allowed' }, 403);
  if (!isJson(request))
    return json({ error: 'Content-Type must be application/json' }, 400);
  let body: unknown;
  try {
    body = await readBody(request);
  } catch {
    return json({ error: 'Invalid request body' }, 400);
  }
  if (path === '/api/inbox/status') return updateStatus(deps.store, hub, body);
  if (path === '/api/inbox/resume') return resumeAssessment(deps, hub, body);
  if (isNotificationMutation(path))
    return updateNotifications(deps.store, hub, path, body);
  if (path === '/api/inbox/add') {
    const parsed = v.safeParse(v.strictObject({ url: v.string() }), body);
    if (!parsed.success) return json({ error: 'Invalid request payload' }, 400);
    try {
      const outcome = await addManualListing(
        deps.store,
        parsed.output.url,
        deps.enqueue,
      );
      const snapshot = deps.store.readSnapshot(() => ({
        listing: getReviewListing(deps.store, outcome.id),
        totals: deps.store.statusCounts(),
        cursor: currentCursor(deps.store),
      }));
      hub.notify();
      return json({ ...outcome, ...snapshot });
    } catch (error) {
      if (error instanceof InvalidListingUrl)
        return json({ error: error.message }, 400);
      return json(
        {
          error:
            'Listing could not be queued. Run repair to recover saved work.',
        },
        503,
      );
    }
  }
  return retryJob(deps, hub, body);
}

function selectedListingId(params: URLSearchParams): number | null {
  const id = params.get('selectedId');
  if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    return null;
  return Number(id);
}

export function requestStreamCursor(request: Request): InboxCursor | null {
  const lastEventId = parseCursor(request.headers.get('last-event-id'));
  if (lastEventId) return lastEventId;
  const params = new URL(request.url).searchParams;
  const queryCursor = parseCursor(params.get('cursor'));
  if (queryCursor) return queryCursor;
  const epoch = params.get('epoch');
  const revision = params.get('revision');
  if (epoch && revision) return parseCursor(`${epoch}:${revision}`);
  return null;
}

export function createInboxHandler(deps: InboxDependencies) {
  const hub =
    deps.streamHub ??
    new InboxStreamHub({
      openStore: () => deps.store,
      closeStoreOnIdle: false,
      redisHealth: deps.redisHealth,
      schedulerExpected: deps.schedulerExpected,
      startedAt,
      ...deps.streamOptions,
    });
  return async (request: Request): Promise<Response> => {
    const host = request.headers.get('host');
    if (!validLocalHost(host, deps.port))
      return json({ error: 'Host is not allowed' }, 403);
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'GET' && path === '/api/inbox/stream') {
      return hub.subscribe(requestStreamCursor(request), request.signal);
    }
    if (request.method === 'GET' && path === '/api/inbox') {
      const now = deps.streamOptions?.now
        ? deps.streamOptions.now()
        : Date.now();
      const health = await evaluateOperationalHealth(deps.store, {
        redisHealth: deps.redisHealth,
        schedulerExpected: deps.schedulerExpected,
        now,
        startedAt: deps.streamOptions?.startedAt ?? startedAt,
      });
      const snapshot = deps.store.readSnapshot(() => ({
        ...filteredInbox(
          deps.store,
          url.searchParams,
          selectedListingId(url.searchParams),
        ),
        notifications: deps.store.notifications(),
      }));
      return json({
        ...snapshot,
        health,
      });
    }
    if (
      request.method !== 'POST' ||
      ![
        '/api/inbox/status',
        '/api/inbox/retry',
        '/api/inbox/resume',
        '/api/inbox/add',
        '/api/inbox/notifications/read',
        '/api/inbox/notifications/clear',
      ].includes(path)
    )
      return json({ error: 'Not found' }, 404);
    return mutation(request, path, deps, hub);
  };
}
