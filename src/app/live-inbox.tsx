'use client';

import { usePathname, useSearchParams } from 'next/navigation.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as v from 'valibot';
import { AddListingDialog } from './add-listing-dialog.tsx';
import { matchesInboxFilters, readFilters } from './inbox-filters.ts';
import {
  HealthAlerts,
  NotificationBell,
  notificationMessage,
} from './operational-alerts.tsx';
import {
  cursorSchema,
  formatCursor,
  type Health,
  type InboxCursor,
  type InboxSnapshot,
  inboxSchema,
  listingSchema,
  type Notification,
  notificationSchema,
  type StatusTotals,
  type StreamMessage,
  statusTotalsSchema,
  streamMessageSchema,
} from './operational-contract.ts';
import {
  type ReviewListing,
  type ReviewLoadState,
  ReviewScreen,
  type ReviewStatus,
} from './review-inbox.tsx';

const STREAM_TIMEOUT_MS = 45_000;
const SNAPSHOT_RETRY_MS = 5_000;
const MIN_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 5_000;

const listingMutationResponseSchema = v.object({
  ok: v.optional(v.boolean()),
  listing: v.optional(listingSchema),
  totals: v.optional(statusTotalsSchema),
  cursor: v.optional(cursorSchema),
});

const notificationsMutationResponseSchema = v.object({
  ok: v.optional(v.boolean()),
  notifications: v.optional(v.array(notificationSchema)),
  cursor: v.optional(cursorSchema),
});

const addListingResponseSchema = v.object({
  added: v.boolean(),
  listing: v.optional(listingSchema),
  totals: v.optional(statusTotalsSchema),
  cursor: v.optional(cursorSchema),
});

async function fetchInbox(
  signal: AbortSignal,
  search: string,
  selectedId: number | null,
  defaultStatus?: ReviewStatus,
): Promise<InboxSnapshot> {
  const params = new URLSearchParams(search);
  if (selectedId !== null) params.set('selectedId', String(selectedId));
  if (defaultStatus && !params.has('status')) {
    params.set('status', defaultStatus);
  }
  const response = await fetch(`/api/inbox?${params}`, {
    signal,
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Could not load listings');
  const result = v.safeParse(inboxSchema, await response.json());
  if (!result.success) throw new Error('Invalid listings response');
  return result.output;
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Inbox stream timed out')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseSseBlock(block: string): StreamMessage | null {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return null;
  const parsed = v.safeParse(
    streamMessageSchema,
    JSON.parse(dataLines.join('\n')),
  );
  if (!parsed.success) throw new Error('Invalid inbox stream message');
  return parsed.output;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onMessage: (message: StreamMessage) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const chunk = await readWithTimeout(reader, STREAM_TIMEOUT_MS);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const message = parseSseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (message) onMessage(message);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function advanceCursor(
  current: InboxCursor | null,
  incoming?: InboxCursor,
): InboxCursor | null {
  if (!incoming) return current;
  if (
    !current ||
    incoming.epoch !== current.epoch ||
    incoming.revision > current.revision
  ) {
    return incoming;
  }
  return current;
}

function activeFiltersFor(search: string, defaultStatus: ReviewStatus) {
  return readFilters(new URLSearchParams(search), defaultStatus);
}

function matchesOrSelected(
  item: ReviewListing,
  filters: ReturnType<typeof activeFiltersFor>,
  selectedId: number | null,
): boolean {
  if (matchesInboxFilters(item, filters)) return true;
  if (item.id !== selectedId) return false;
  return matchesInboxFilters(item, {
    ...filters,
    status: item.reviewStatus,
  });
}

function upsertOrDiscardListing(
  current: ReviewLoadState,
  incoming: ReviewListing,
  selectedId: number | null,
  search: string,
  defaultStatus: ReviewStatus,
  totals: StatusTotals | null,
  cursor: InboxCursor | null,
): ReviewLoadState {
  if (current.status !== 'ready') return current;
  const filters = activeFiltersFor(search, defaultStatus);
  const matches = matchesOrSelected(incoming, filters, selectedId);
  const exists = current.listings.some((item) => item.id === incoming.id);
  let listings = current.listings;
  if (matches && exists) {
    listings = current.listings.map((item) =>
      item.id === incoming.id ? incoming : item,
    );
  } else if (matches) {
    listings = [...current.listings, incoming].sort((a, b) => b.id - a.id);
  } else if (exists) {
    listings = current.listings.filter((item) => item.id !== incoming.id);
  }
  return {
    status: 'ready',
    listings,
    total: totals ? totals[filters.status] : current.total,
    cursor: cursor ?? current.cursor,
  };
}

function recordLatestListings(
  latestById: Map<number, ReviewListing>,
  listings: ReviewListing[],
): void {
  for (const item of listings) {
    const known = latestById.get(item.id);
    if (!known || item.revision >= known.revision) {
      latestById.set(item.id, item);
    }
  }
}

function buildSnapshotListings(
  inbox: InboxSnapshot,
  latestById: Map<number, ReviewListing>,
  selectedId: number | null,
  filterQuery: string,
  defaultStatus: ReviewStatus,
): { listings: ReviewListing[]; status: ReviewStatus } {
  recordLatestListings(latestById, inbox.listings);
  const filters = activeFiltersFor(filterQuery, defaultStatus);
  const byId = new Map<number, ReviewListing>();
  for (const item of inbox.listings) {
    const latest = latestById.get(item.id) ?? item;
    if (matchesOrSelected(latest, filters, selectedId)) {
      byId.set(latest.id, latest);
    }
  }
  const snapshotRevision = inbox.cursor?.revision ?? Number.MAX_SAFE_INTEGER;
  for (const item of latestById.values()) {
    if (item.revision <= snapshotRevision && item.id !== selectedId) continue;
    if (matchesOrSelected(item, filters, selectedId)) byId.set(item.id, item);
    else byId.delete(item.id);
  }
  return {
    listings: [...byId.values()].sort((a, b) => b.id - a.id),
    status: filters.status,
  };
}

function streamEndpointUrl(cursor: InboxCursor | null): string {
  if (!cursor) return '/api/inbox/stream';
  const params = new URLSearchParams({ cursor: formatCursor(cursor) });
  return `/api/inbox/stream?${params}`;
}

async function openInboxStream(
  cursor: InboxCursor | null,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetch(streamEndpointUrl(cursor), {
    signal,
    cache: 'no-store',
    headers: { accept: 'text/event-stream' },
  });
  if (!response.ok || !response.body) {
    throw new Error('Could not connect to inbox stream');
  }
  return response.body;
}

function mergeUniqueToasts(
  current: Notification[],
  arriving: Notification[],
): Notification[] {
  const existing = new Set(current.map((item) => item.id));
  const unique = arriving.filter((item) => !existing.has(item.id));
  return unique.length ? [...current, ...unique] : current;
}

interface DefaultStatusState {
  id: number | null;
  status: ReviewStatus;
  resolved: boolean;
}

function parseSelectedId(pathname: string): number | null {
  return /^\/[1-9]\d*$/.test(pathname) ? Number(pathname.slice(1)) : null;
}

function initialDefaultStatus(
  initialState: ReviewLoadState,
  selectedId: number | null,
): DefaultStatusState {
  if (initialState.status !== 'ready') {
    return { id: selectedId, status: 'active', resolved: false };
  }
  const found = initialState.listings.find((item) => item.id === selectedId);
  return {
    id: selectedId,
    status: found?.reviewStatus ?? 'active',
    resolved: true,
  };
}

function syncDefaultStatus(
  current: DefaultStatusState,
  selectedId: number | null,
  latestById: Map<number, ReviewListing>,
  state: ReviewLoadState,
): DefaultStatusState {
  if (current.id === selectedId) return current;
  const fromLatest =
    selectedId !== null ? latestById.get(selectedId) : undefined;
  const fromState =
    state.status === 'ready'
      ? state.listings.find((item) => item.id === selectedId)
      : undefined;
  const known = fromLatest ?? fromState;
  return {
    id: selectedId,
    status: known?.reviewStatus ?? 'active',
    resolved: Boolean(known) || selectedId === null,
  };
}

function resolveSnapshotDefaultStatus(
  current: DefaultStatusState,
  selectedId: number | null,
  listings: ReviewListing[],
): DefaultStatusState {
  if (current.resolved || current.id !== selectedId) return current;
  const found = listings.find((item) => item.id === selectedId);
  return {
    id: selectedId,
    status: found?.reviewStatus ?? 'active',
    resolved: true,
  };
}

export function LiveInbox({
  initialState,
  initialNow,
}: {
  initialState: ReviewLoadState;
  initialNow: number;
}) {
  const [state, setState] = useState<ReviewLoadState>(initialState);
  const [now, setNow] = useState(initialNow);
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const selectedId = parseSelectedId(pathname);
  const [refreshError, setRefreshError] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [toasts, setToasts] = useState<Notification[]>([]);

  const activeRef = useRef(false);
  const searchRef = useRef(search);
  searchRef.current = search;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const cursorRef = useRef<InboxCursor | null>(
    initialState.status === 'ready' && initialState.cursor
      ? initialState.cursor
      : null,
  );
  const latestListingsRef = useRef<Map<number, ReviewListing>>(
    new Map(
      initialState.status === 'ready'
        ? initialState.listings.map((item) => [item.id, item])
        : [],
    ),
  );
  const defaultStatusRef = useRef<DefaultStatusState>(
    initialDefaultStatus(initialState, selectedId),
  );
  defaultStatusRef.current = syncDefaultStatus(
    defaultStatusRef.current,
    selectedId,
    latestListingsRef.current,
    state,
  );
  const totalsRef = useRef<StatusTotals | null>(null);
  const seenRef = useRef<number | null>(null);
  const liveReadyRef = useRef(false);
  const reconnectingRef = useRef(false);
  const snapshotReadyRef = useRef(false);

  const snapshotRequestRef = useRef<AbortController | null>(null);
  const snapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRequestRef = useRef<AbortController | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamAttemptRef = useRef(0);

  const applyNotifications = useCallback(
    (next: Notification[], allowToast: boolean) => {
      const newest = next[0]?.id ?? 0;
      if (
        allowToast &&
        seenRef.current !== null &&
        document.visibilityState === 'visible'
      ) {
        const previous = seenRef.current;
        const arriving = next.filter((item) => item.id > previous).reverse();
        if (arriving.length) {
          setToasts((current) => mergeUniqueToasts(current, arriving));
        }
      }
      seenRef.current = Math.max(seenRef.current ?? 0, newest);
      setNotifications(next);
    },
    [],
  );

  const reconcileListing = useCallback(
    (incoming: ReviewListing, totals?: StatusTotals, cursor?: InboxCursor) => {
      cursorRef.current = advanceCursor(cursorRef.current, cursor);
      const existing = latestListingsRef.current.get(incoming.id);
      if (existing && incoming.revision < existing.revision) return;
      latestListingsRef.current.set(incoming.id, incoming);
      if (totals) totalsRef.current = totals;
      setState((current) =>
        upsertOrDiscardListing(
          current,
          incoming,
          selectedIdRef.current,
          searchRef.current,
          defaultStatusRef.current.status,
          totalsRef.current,
          cursorRef.current,
        ),
      );
      setNow(Date.now());
    },
    [],
  );

  const applyTotals = useCallback((totals: StatusTotals) => {
    totalsRef.current = totals;
    setState((current) => {
      if (current.status !== 'ready') return current;
      const filters = activeFiltersFor(
        searchRef.current,
        defaultStatusRef.current.status,
      );
      return { ...current, total: totals[filters.status] };
    });
  }, []);

  const applySnapshot = useCallback(
    (inbox: InboxSnapshot, filterQuery: string) => {
      cursorRef.current = advanceCursor(cursorRef.current, inbox.cursor);
      defaultStatusRef.current = resolveSnapshotDefaultStatus(
        defaultStatusRef.current,
        selectedIdRef.current,
        inbox.listings,
      );
      const { listings, status } = buildSnapshotListings(
        inbox,
        latestListingsRef.current,
        selectedIdRef.current,
        filterQuery,
        defaultStatusRef.current.status,
      );
      const total = totalsRef.current ? totalsRef.current[status] : inbox.total;
      applyNotifications(inbox.notifications, liveReadyRef.current);
      setHealth(inbox.health);
      setState({
        status: 'ready',
        listings,
        total,
        cursor: cursorRef.current ?? inbox.cursor,
      });
      setNow(Date.now());
    },
    [applyNotifications],
  );

  const connectStreamRef = useRef<() => void>(() => {});
  const loadSnapshotRef = useRef<(fromReset?: boolean) => Promise<void>>(
    async () => {},
  );

  const clearSnapshotTimer = useCallback(() => {
    if (snapshotTimerRef.current) {
      clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }
  }, []);

  const clearStreamTimer = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
  }, []);

  const onSnapshotLoaded = useCallback(
    (inbox: InboxSnapshot, filterQuery: string, fromReset: boolean) => {
      snapshotRequestRef.current = null;
      snapshotReadyRef.current = true;
      applySnapshot(inbox, filterQuery);
      if (fromReset) liveReadyRef.current = true;
      const shouldConnect =
        !streamRequestRef.current && !streamTimerRef.current;
      if (shouldConnect || liveReadyRef.current) setRefreshError(false);
      if (shouldConnect) connectStreamRef.current();
    },
    [applySnapshot],
  );

  const onSnapshotFailed = useCallback((fromReset: boolean) => {
    snapshotRequestRef.current = null;
    seenRef.current = null;
    setState((current) =>
      current.status === 'ready' ? current : { status: 'error' },
    );
    setRefreshError(true);
    snapshotTimerRef.current = setTimeout(() => {
      snapshotTimerRef.current = null;
      void loadSnapshotRef.current(fromReset);
    }, SNAPSHOT_RETRY_MS);
  }, []);

  const loadSnapshot = useCallback(
    async (fromReset = false) => {
      if (!activeRef.current) return;
      snapshotRequestRef.current?.abort();
      clearSnapshotTimer();
      const controller = new AbortController();
      snapshotRequestRef.current = controller;
      const filterQuery = searchRef.current;
      const isCurrent = () => activeRef.current && !controller.signal.aborted;
      try {
        const inbox = await fetchInbox(
          controller.signal,
          filterQuery,
          selectedIdRef.current,
          defaultStatusRef.current.resolved
            ? defaultStatusRef.current.status
            : undefined,
        );
        if (isCurrent()) onSnapshotLoaded(inbox, filterQuery, fromReset);
      } catch {
        if (isCurrent()) onSnapshotFailed(fromReset);
      }
    },
    [clearSnapshotTimer, onSnapshotFailed, onSnapshotLoaded],
  );
  loadSnapshotRef.current = loadSnapshot;

  const handleStreamMessage = useCallback(
    (message: StreamMessage) => {
      if (message.type === 'listing') {
        reconcileListing(message.listing, message.totals, message.cursor);
        return;
      }
      if (message.type === 'notifications') {
        cursorRef.current = message.cursor;
        applyNotifications(message.notifications, liveReadyRef.current);
        return;
      }
      if (message.type === 'health') {
        setHealth(message.health);
        return;
      }
      const nextCursor = advanceCursor(cursorRef.current, message.cursor);
      const cursorChanged = nextCursor !== cursorRef.current;
      cursorRef.current = message.cursor;
      if (
        reconnectingRef.current ||
        cursorChanged ||
        message.type === 'reset'
      ) {
        applyNotifications(message.notifications, false);
        setHealth(message.health);
      }
      streamAttemptRef.current = 0;
      reconnectingRef.current = false;
      if (message.type === 'ready') {
        applyTotals(message.totals);
        liveReadyRef.current = true;
        if (!snapshotRequestRef.current && !snapshotTimerRef.current) {
          setRefreshError(false);
        }
        return;
      }
      totalsRef.current = message.totals;
      latestListingsRef.current.clear();
      void loadSnapshotRef.current(true);
    },
    [applyNotifications, applyTotals, reconcileListing],
  );

  const scheduleStreamReconnect = useCallback(() => {
    streamRequestRef.current = null;
    liveReadyRef.current = false;
    reconnectingRef.current = true;
    seenRef.current = null;
    setRefreshError(true);
    const delay = Math.min(
      MIN_RECONNECT_MS * 2 ** streamAttemptRef.current,
      MAX_RECONNECT_MS,
    );
    streamAttemptRef.current += 1;
    streamTimerRef.current = setTimeout(() => {
      streamTimerRef.current = null;
      void connectStreamRef.current();
    }, delay);
  }, []);

  const connectStream = useCallback(async () => {
    if (!activeRef.current) return;
    streamRequestRef.current?.abort();
    clearStreamTimer();
    const controller = new AbortController();
    streamRequestRef.current = controller;
    const isCurrent = () => activeRef.current && !controller.signal.aborted;
    try {
      const body = await openInboxStream(cursorRef.current, controller.signal);
      await consumeSseStream(body, controller.signal, (message) => {
        if (isCurrent()) handleStreamMessage(message);
      });
      if (isCurrent()) throw new Error('Inbox stream closed');
    } catch {
      if (isCurrent()) scheduleStreamReconnect();
    }
  }, [clearStreamTimer, handleStreamMessage, scheduleStreamReconnect]);
  connectStreamRef.current = () => {
    void connectStream();
  };

  useEffect(() => {
    activeRef.current = true;
    const visibilityChanged = () => {
      if (document.visibilityState !== 'visible') {
        seenRef.current = null;
        return;
      }
      if (!snapshotReadyRef.current || snapshotTimerRef.current) {
        void loadSnapshotRef.current();
      } else if (!streamRequestRef.current) {
        streamAttemptRef.current = 0;
        connectStreamRef.current();
      }
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      activeRef.current = false;
      liveReadyRef.current = false;
      document.removeEventListener('visibilitychange', visibilityChanged);
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      clearSnapshotTimer();
      streamRequestRef.current?.abort();
      streamRequestRef.current = null;
      clearStreamTimer();
    };
  }, [clearSnapshotTimer, clearStreamTimer]);

  useEffect(() => {
    if (!activeRef.current) return;
    searchRef.current = search;
    void loadSnapshot();
  }, [loadSnapshot, search]);

  useEffect(() => {
    if (!toasts.length) return;
    const timeout = setTimeout(() => setToasts([]), 6000);
    return () => clearTimeout(timeout);
  }, [toasts]);

  async function mutateListing(
    path: string,
    body: object,
    fallbackUpdate?: () => void,
  ) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Action failed');
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const parsed = v.safeParse(listingMutationResponseSchema, payload);
    if (parsed.success && parsed.output.listing) {
      reconcileListing(
        parsed.output.listing,
        parsed.output.totals,
        parsed.output.cursor,
      );
      return;
    }
    fallbackUpdate?.();
  }

  async function mutateNotifications(path: string, body: object) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Action failed');
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const parsed = v.safeParse(notificationsMutationResponseSchema, payload);
    if (parsed.success && parsed.output.notifications) {
      cursorRef.current = advanceCursor(
        cursorRef.current,
        parsed.output.cursor,
      );
      applyNotifications(parsed.output.notifications, false);
    }
  }

  const selectListing = useCallback(
    (
      id: number | null,
      mode: 'push' | 'replace' = 'push',
      search = window.location.search,
    ) => {
      const path = id === null ? '/' : `/${id}`;
      if (
        window.location.pathname === path &&
        window.location.search === search
      )
        return;
      const url = `${path}${search}${window.location.hash}`;
      if (mode === 'replace') window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
    },
    [],
  );

  return (
    <>
      {toasts.length > 0 && (
        <div className="notification-toast" role="status">
          {toasts.map((toast) => (
            <p key={toast.id}>{notificationMessage(toast)}</p>
          ))}
        </div>
      )}
      <ReviewScreen
        alertContent={
          <HealthAlerts
            health={health}
            stale={refreshError}
            onResume={async () => {
              const response = await fetch('/api/inbox/resume', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              });
              if (!response.ok) throw new Error('Could not resume assessment');
            }}
          />
        }
        addControl={
          <div className="review__actions">
            <NotificationBell
              notifications={notifications}
              onRead={(boundary) =>
                mutateNotifications('/api/inbox/notifications/read', {
                  boundary,
                })
              }
              onClear={(boundary) =>
                mutateNotifications('/api/inbox/notifications/clear', {
                  boundary,
                })
              }
            />
            <AddListingDialog
              onAdd={async (url) => {
                const response = await fetch('/api/inbox/add', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ url }),
                });
                const body: unknown = await response.json();
                const parsed = v.safeParse(addListingResponseSchema, body);
                if (!response.ok || !parsed.success) {
                  const failure = v.safeParse(
                    v.object({ error: v.string() }),
                    body,
                  );
                  throw new Error(
                    failure.success
                      ? failure.output.error
                      : 'Could not add listing.',
                  );
                }
                if (parsed.output.listing) {
                  reconcileListing(
                    parsed.output.listing,
                    parsed.output.totals,
                    parsed.output.cursor,
                  );
                }
                return { added: parsed.output.added };
              }}
            />
          </div>
        }
        state={state}
        now={now}
        selectedId={selectedId}
        search={search ? `?${search}` : ''}
        onSearchChange={(next) => {
          const url = `${window.location.pathname}${next}${window.location.hash}`;
          window.history.replaceState(null, '', url);
        }}
        onSelect={selectListing}
        onReload={() => void loadSnapshot()}
        onStatusChange={(id: number, status: ReviewStatus) =>
          mutateListing('/api/inbox/status', { id, status }, () => {
            setState((current) =>
              current.status === 'ready'
                ? {
                    ...current,
                    listings: current.listings.map((listing) =>
                      listing.id === id
                        ? { ...listing, reviewStatus: status }
                        : listing,
                    ),
                  }
                : current,
            );
          })
        }
        onRetry={(id: number) => mutateListing('/api/inbox/retry', { id })}
      />
    </>
  );
}
