import type { SqliteStore } from '../infra/sqlite.ts';
import { diagnosticError } from '../infra/worker-diagnostics.ts';
import {
  formatCursor,
  type Health,
  type InboxCursor,
  type StreamMessage,
} from './operational-contract.ts';
import { operationalHealth } from './operational-health.ts';
import { getReviewListing } from './review-data.ts';

const encoder = new TextEncoder();

export interface InboxStreamOptions {
  openStore(): SqliteStore;
  closeStoreOnIdle?: boolean;
  redisHealth(): Promise<'ready' | 'unavailable'>;
  schedulerExpected?(): Promise<boolean>;
  now?(): number;
  startedAt?: number;
  pollIntervalMs?: number;
  coalesceMs?: number;
  healthIntervalMs?: number;
  heartbeatIntervalMs?: number;
  maxBufferedEvents?: number;
}

interface Subscriber {
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  queue: Uint8Array[];
  pulling: boolean;
  closed: boolean;
  revision: number;
  cleanupAbort?: () => void;
}

interface RevisionSnapshot {
  epoch: string;
  revision: number;
  notificationsRevision: number;
  heartbeatsRevision: number;
}

export function combinedRedisHealth(
  probe: 'ready' | 'unavailable',
  reported: 'ready' | 'unavailable' | 'unknown' | 'disabled',
): 'ready' | 'unavailable' {
  return probe === 'unavailable' || reported === 'unavailable'
    ? 'unavailable'
    : 'ready';
}

export async function evaluateOperationalHealth(
  store: SqliteStore,
  options: {
    redisHealth(): Promise<'ready' | 'unavailable'>;
    schedulerExpected?(): Promise<boolean>;
    now: number;
    startedAt: number;
  },
): Promise<Health> {
  const heartbeats = store.heartbeats();
  let schedulerExpected: boolean | null = true;
  try {
    if (options.schedulerExpected)
      schedulerExpected = await options.schedulerExpected();
  } catch (error) {
    console.error('[health] Cannot load discovery configuration:', error);
    schedulerExpected = null;
  }
  const redis = await options.redisHealth();
  const health = operationalHealth(
    heartbeats,
    options.now,
    options.startedAt,
    schedulerExpected,
  );
  const gate = store.findAssessmentGate();
  return {
    ...health,
    redis: combinedRedisHealth(redis, health.redis),
    automPaymentRequired: store.automPaymentRequired(),
    assessment: gate
      ? {
          state: gate.state,
          provider: gate.provider,
          reason: gate.lastError
            ? diagnosticError(new Error(gate.lastError)).message
            : null,
          resetAt:
            gate.resetAt === null ? null : new Date(gate.resetAt).toISOString(),
          resumeState:
            gate.probeToken && gate.probeLeaseUntil > options.now
              ? 'probing'
              : gate.resumeRequested
                ? 'waiting_for_job'
                : 'idle',
        }
      : null,
  };
}

function sameHealth(a: Health | null, b: Health): boolean {
  return (
    a !== null &&
    a.workers === b.workers &&
    a.scheduler === b.scheduler &&
    a.redis === b.redis &&
    a.automPaymentRequired === b.automPaymentRequired &&
    JSON.stringify(a.assessment) === JSON.stringify(b.assessment)
  );
}

function formatSseMessage(message: StreamMessage): Uint8Array {
  const id = 'cursor' in message ? `id: ${formatCursor(message.cursor)}\n` : '';
  return encoder.encode(`${id}data: ${JSON.stringify(message)}\n\n`);
}

const heartbeatFrame = encoder.encode(': heartbeat\n\n');

const unknownHealth: Health = {
  workers: 'unknown',
  scheduler: 'unknown',
  redis: 'unknown',
};

export class InboxStreamHub {
  private readonly options: Required<
    Pick<
      InboxStreamOptions,
      | 'closeStoreOnIdle'
      | 'now'
      | 'startedAt'
      | 'pollIntervalMs'
      | 'coalesceMs'
      | 'healthIntervalMs'
      | 'heartbeatIntervalMs'
      | 'maxBufferedEvents'
    >
  > &
    InboxStreamOptions;
  private store: SqliteStore | null = null;
  private readonly subscribers = new Set<Subscriber>();
  private lastState: RevisionSnapshot | null = null;
  private lastHealth: Health | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private healthCheckInFlight: Promise<void> | null = null;

  constructor(options: InboxStreamOptions) {
    const now = options.now ?? Date.now;
    this.options = {
      ...options,
      closeStoreOnIdle: options.closeStoreOnIdle ?? true,
      now,
      startedAt: options.startedAt ?? now(),
      pollIntervalMs: options.pollIntervalMs ?? 250,
      coalesceMs: options.coalesceMs ?? 50,
      healthIntervalMs: options.healthIntervalMs ?? 2000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15000,
      maxBufferedEvents: options.maxBufferedEvents ?? 256,
    };
  }

  get activeCount(): number {
    return this.subscribers.size;
  }

  get isObserving(): boolean {
    return (
      this.pollTimer !== null ||
      this.healthTimer !== null ||
      this.heartbeatTimer !== null ||
      this.coalesceTimer !== null
    );
  }

  notify(): void {
    if (!this.subscribers.size || this.coalesceTimer !== null) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      this.pollOnce();
    }, this.options.coalesceMs);
  }

  pollOnce(): void {
    if (!this.subscribers.size) return;
    try {
      const store = this.ensureStore();
      const current = store.inboxState();
      if (!this.lastState) {
        this.lastState = current;
        return;
      }
      if (
        current.epoch !== this.lastState.epoch ||
        current.revision < this.lastState.revision
      ) {
        this.broadcastReset(store);
        return;
      }
      if (current.revision > this.lastState.revision) {
        this.broadcastDelta(store, this.lastState);
        return;
      }
      if (current.heartbeatsRevision !== this.lastState.heartbeatsRevision) {
        this.lastState = current;
        void this.refreshHealth();
      }
    } catch {
      this.disconnectAll();
    }
  }

  private broadcastReset(store: SqliteStore): void {
    const snapshot = store.readSnapshot(() => ({
      state: store.inboxState(),
      totals: store.statusCounts(),
      notifications: store.notifications(),
    }));
    this.lastState = snapshot.state;
    this.broadcast({
      type: 'reset',
      cursor: {
        epoch: snapshot.state.epoch,
        revision: snapshot.state.revision,
      },
      totals: snapshot.totals,
      notifications: snapshot.notifications,
      health: this.lastHealth ?? unknownHealth,
    });
    void this.refreshHealth();
  }

  private broadcastDelta(store: SqliteStore, previous: RevisionSnapshot): void {
    const delta = store.readSnapshot(() => {
      const state = store.inboxState();
      const ids = store.changedListingIds(previous.revision);
      const listings = ids
        .map((id) => getReviewListing(store, id))
        .filter((item) => item !== undefined);
      const totals = ids.length ? store.statusCounts() : null;
      const notifications =
        state.notificationsRevision > previous.notificationsRevision
          ? store.notifications()
          : null;
      return { state, listings, totals, notifications };
    });
    this.lastState = delta.state;
    if (delta.totals) {
      for (const listing of delta.listings) {
        this.broadcast(
          {
            type: 'listing',
            cursor: {
              epoch: delta.state.epoch,
              revision: listing.revision,
            },
            listing,
            totals: delta.totals,
          },
          listing.revision,
        );
      }
    }
    if (delta.notifications) {
      this.broadcast({
        type: 'notifications',
        cursor: {
          epoch: delta.state.epoch,
          revision: delta.state.revision,
        },
        notifications: delta.notifications,
      });
    }
    if (delta.state.heartbeatsRevision !== previous.heartbeatsRevision) {
      void this.refreshHealth();
    }
  }

  async refreshHealth(): Promise<void> {
    if (!this.subscribers.size) return;
    if (this.healthCheckInFlight) return this.healthCheckInFlight;
    const check = (async () => {
      try {
        const store = this.ensureStore();
        store.inboxState();
        const health = await evaluateOperationalHealth(store, {
          redisHealth: this.options.redisHealth,
          schedulerExpected: this.options.schedulerExpected,
          now: this.options.now(),
          startedAt: this.options.startedAt,
        });
        if (!this.subscribers.size) return;
        if (!sameHealth(this.lastHealth, health)) {
          this.lastHealth = health;
          this.broadcast({ type: 'health', health });
        }
      } catch {
        this.disconnectAll();
      } finally {
        this.healthCheckInFlight = null;
      }
    })();
    this.healthCheckInFlight = check;
    return check;
  }

  sendHeartbeat(): void {
    if (!this.subscribers.size) return;
    try {
      const store = this.ensureStore();
      store.inboxState();
      for (const subscriber of [...this.subscribers]) {
        this.enqueueRaw(subscriber, heartbeatFrame);
      }
    } catch {
      this.disconnectAll();
    }
  }

  async subscribe(
    cursor: InboxCursor | null,
    signal?: AbortSignal,
  ): Promise<Response> {
    let store: SqliteStore;
    let health: Health;
    try {
      store = this.ensureStore();
      store.inboxState();
      health = await evaluateOperationalHealth(store, {
        redisHealth: this.options.redisHealth,
        schedulerExpected: this.options.schedulerExpected,
        now: this.options.now(),
        startedAt: this.options.startedAt,
      });
    } catch {
      if (!this.subscribers.size) this.closeStore();
      return Response.json(
        { error: 'Inbox stream unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      );
    }

    if (signal?.aborted) {
      if (!this.subscribers.size) this.closeStore();
      return new Response(null, { status: 499 });
    }

    let initialMessages: StreamMessage[];
    let initialState: RevisionSnapshot;
    try {
      if (this.subscribers.size > 0) this.pollOnce();
      store = this.ensureStore();
      const handshake = this.readHandshake(store, cursor, health);
      initialState = handshake.state;
      initialMessages = handshake.messages;
    } catch {
      if (!this.subscribers.size) this.closeStore();
      return Response.json(
        { error: 'Inbox stream unavailable' },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      );
    }

    const subscriber: Subscriber = {
      controller: null,
      queue: [],
      pulling: false,
      closed: false,
      revision: initialState.revision,
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          subscriber.controller = controller;
          this.lastState = initialState;
          this.lastHealth = health;
          this.subscribers.add(subscriber);
          this.startTimers();
          if (signal) {
            const onAbort = () => this.removeSubscriber(subscriber);
            signal.addEventListener('abort', onAbort, { once: true });
            subscriber.cleanupAbort = () =>
              signal.removeEventListener('abort', onAbort);
          }
          for (const message of initialMessages) {
            this.enqueueRaw(subscriber, formatSseMessage(message));
          }
        },
        pull: (controller) => {
          if (subscriber.closed) return;
          const next = subscriber.queue.shift();
          if (next) controller.enqueue(next);
          else subscriber.pulling = true;
        },
        cancel: () => {
          this.removeSubscriber(subscriber);
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  }

  private readHandshake(
    store: SqliteStore,
    cursor: InboxCursor | null,
    health: Health,
  ): { state: RevisionSnapshot; messages: StreamMessage[] } {
    return store.readSnapshot(() => {
      const state = store.inboxState();
      const totals = store.statusCounts();
      const notifications = store.notifications();
      const cursorValid =
        cursor !== null &&
        cursor.epoch === state.epoch &&
        cursor.revision <= state.revision;
      if (!cursorValid) {
        return {
          state,
          messages: [
            {
              type: 'reset' as const,
              cursor: { epoch: state.epoch, revision: state.revision },
              totals,
              notifications,
              health,
            },
          ],
        };
      }
      const changedIds = store.changedListingIds(cursor.revision);
      const listingMessages: StreamMessage[] = changedIds
        .map((id) => getReviewListing(store, id))
        .filter((item) => item !== undefined)
        .map((listing) => ({
          type: 'listing' as const,
          cursor: { epoch: state.epoch, revision: listing.revision },
          listing,
          totals,
        }));
      return {
        state,
        messages: [
          ...listingMessages,
          {
            type: 'ready' as const,
            cursor: { epoch: state.epoch, revision: state.revision },
            totals,
            notifications,
            health,
          },
        ],
      };
    });
  }

  close(): void {
    this.disconnectAll();
  }

  private ensureStore(): SqliteStore {
    if (!this.store) {
      this.store = this.options.openStore();
    }
    return this.store;
  }

  private closeStore(): void {
    if (this.store && this.options.closeStoreOnIdle) {
      try {
        this.store.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
    this.store = null;
    this.lastState = null;
    this.lastHealth = null;
  }

  private startTimers(): void {
    if (!this.pollTimer && this.options.pollIntervalMs > 0) {
      this.pollTimer = setInterval(
        () => this.pollOnce(),
        this.options.pollIntervalMs,
      );
    }
    if (!this.healthTimer && this.options.healthIntervalMs > 0) {
      this.healthTimer = setInterval(
        () => void this.refreshHealth(),
        this.options.healthIntervalMs,
      );
    }
    if (!this.heartbeatTimer && this.options.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(
        () => this.sendHeartbeat(),
        this.options.heartbeatIntervalMs,
      );
    }
  }

  private stopTimers(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private broadcast(message: StreamMessage, minRevision?: number): void {
    const encoded = formatSseMessage(message);
    for (const subscriber of [...this.subscribers]) {
      if (minRevision !== undefined && subscriber.revision >= minRevision)
        continue;
      if ('cursor' in message && message.cursor.revision > subscriber.revision)
        subscriber.revision = message.cursor.revision;
      this.enqueueRaw(subscriber, encoded);
    }
  }

  private enqueueRaw(subscriber: Subscriber, frame: Uint8Array): void {
    if (subscriber.closed || !subscriber.controller) return;
    if (subscriber.pulling && subscriber.queue.length === 0) {
      subscriber.pulling = false;
      try {
        subscriber.controller.enqueue(frame);
      } catch {
        this.removeSubscriber(subscriber);
      }
      return;
    }
    if (subscriber.queue.length >= this.options.maxBufferedEvents) {
      this.removeSubscriber(subscriber);
      return;
    }
    subscriber.queue.push(frame);
  }

  private removeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    subscriber.queue.length = 0;
    subscriber.pulling = false;
    subscriber.cleanupAbort?.();
    subscriber.cleanupAbort = undefined;
    this.subscribers.delete(subscriber);
    if (subscriber.controller) {
      try {
        subscriber.controller.close();
      } catch {
        // Stream controller may already be closed or cancelled.
      }
      subscriber.controller = null;
    }
    if (this.subscribers.size === 0) {
      this.stopTimers();
      this.closeStore();
    }
  }

  private disconnectAll(): void {
    for (const subscriber of [...this.subscribers]) {
      this.removeSubscriber(subscriber);
    }
    this.stopTimers();
    this.closeStore();
  }
}
