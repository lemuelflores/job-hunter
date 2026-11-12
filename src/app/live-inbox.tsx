'use client';

import { usePathname, useSearchParams } from 'next/navigation.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as v from 'valibot';
import { AssessmentSchema } from '../core/assessment.ts';
import { REVIEW_STATUSES } from '../core/listing.ts';
import { AddListingDialog } from './add-listing-dialog.tsx';
import {
  HealthAlerts,
  NotificationBell,
  notificationMessage,
} from './operational-alerts.tsx';
import {
  type Health,
  healthSchema,
  type Notification,
  notificationSchema,
} from './operational-contract.ts';
import {
  type ReviewLoadState,
  ReviewScreen,
  type ReviewStatus,
} from './review-inbox.tsx';

const listingSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  company: v.string(),
  location: v.string(),
  title: v.string(),
  url: v.string(),
  source: v.string(),
  postedAt: v.nullable(v.string()),
  foundAt: v.nullable(v.string()),
  reviewStatus: v.picklist(REVIEW_STATUSES),
  processing: v.picklist([
    'waiting',
    'complete',
    'failed',
    'unavailable',
    'not_scheduled',
  ]),
  assessment: v.nullable(AssessmentSchema),
  error: v.nullable(v.string()),
});
const inboxSchema = v.object({
  listings: v.array(listingSchema),
  total: v.pipe(v.number(), v.integer(), v.minValue(0)),
  notifications: v.array(notificationSchema),
  health: healthSchema,
});

async function fetchInbox(
  signal: AbortSignal,
  search: string,
  selectedId: number | null,
) {
  const params = new URLSearchParams(search);
  if (selectedId !== null) params.set('selectedId', String(selectedId));
  const response = await fetch(`/api/inbox?${params}`, {
    signal,
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Could not load listings');
  const result = v.safeParse(inboxSchema, await response.json());
  if (!result.success) throw new Error('Invalid listings response');
  return result.output;
}

function newNotification(
  notifications: Notification[],
  previous: number | null,
): Notification[] {
  if (previous === null || document.visibilityState !== 'visible') return [];
  return notifications.filter((item) => item.id > previous).reverse();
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
  const selectedId = /^\/[1-9]\d*$/.test(pathname)
    ? Number(pathname.slice(1))
    : null;
  const [refreshError, setRefreshError] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [toasts, setToasts] = useState<Notification[]>([]);
  const seen = useRef<number | null>(null);
  const active = useRef(false);
  const request = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyInbox = useCallback((inbox: v.InferOutput<typeof inboxSchema>) => {
    const newest = inbox.notifications[0]?.id ?? 0;
    const arriving = newNotification(inbox.notifications, seen.current);
    if (arriving.length) setToasts((current) => [...current, ...arriving]);
    seen.current = Math.max(seen.current ?? 0, newest);
    setNotifications(inbox.notifications);
    setHealth(inbox.health);
    setState({ status: 'ready', listings: inbox.listings, total: inbox.total });
    setNow(Date.now());
    setRefreshError(false);
  }, []);

  const load = useCallback(async () => {
    if (!active.current) return;
    request.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => active.current && !controller.signal.aborted;
    try {
      const inbox = await fetchInbox(controller.signal, search, selectedId);
      if (!isCurrent()) return;
      applyInbox(inbox);
    } catch {
      if (!isCurrent()) return;
      seen.current = null;
      setState((current) =>
        current.status === 'ready' ? current : { status: 'error' },
      );
      setRefreshError(true);
    } finally {
      if (isCurrent()) timer.current = setTimeout(() => void load(), 5000);
    }
  }, [applyInbox, search, selectedId]);

  useEffect(() => {
    active.current = true;
    void load();
    const visibilityChanged = () => {
      seen.current = null;
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      active.current = false;
      document.removeEventListener('visibilitychange', visibilityChanged);
      request.current?.abort();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  useEffect(() => {
    if (!toasts.length) return;
    const timeout = setTimeout(() => setToasts([]), 6000);
    return () => clearTimeout(timeout);
  }, [toasts]);

  async function mutate(path: string, body: object, onSuccess?: () => void) {
    request.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error('Action failed');
      onSuccess?.();
    } finally {
      await load();
    }
  }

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
        alertContent={<HealthAlerts health={health} stale={refreshError} />}
        addControl={
          <div className="review__actions">
            <NotificationBell
              notifications={notifications}
              onRead={(boundary) =>
                mutate('/api/inbox/notifications/read', { boundary })
              }
              onClear={(boundary) =>
                mutate('/api/inbox/notifications/clear', { boundary })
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
                const parsed = v.safeParse(
                  v.object({ added: v.boolean() }),
                  body,
                );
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
                await load();
                return parsed.output;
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
        onSelect={(id, mode = 'push', search = window.location.search) => {
          const path = id === null ? '/' : `/${id}`;
          if (
            window.location.pathname === path &&
            window.location.search === search
          )
            return;
          const url = `${path}${search}${window.location.hash}`;
          if (mode === 'replace') window.history.replaceState(null, '', url);
          else window.history.pushState(null, '', url);
        }}
        onReload={() => void load()}
        onStatusChange={(id: number, status: ReviewStatus) =>
          mutate('/api/inbox/status', { id, status }, () => {
            setState((current) =>
              current.status === 'ready'
                ? {
                    status: 'ready',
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
        onRetry={(id: number) => mutate('/api/inbox/retry', { id })}
      />
    </>
  );
}
