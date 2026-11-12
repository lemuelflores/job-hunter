'use client';

import * as Popover from '@radix-ui/react-popover';
import { useState } from 'react';
import type { Health, Notification } from './operational-contract.ts';

export function notificationMessage(item: Notification): string {
  const name =
    item.source === 'google' ? `Google (${item.target})` : 'Freehire';
  if (item.kind === 'scheduler_enqueue_failed')
    return `${name} scheduled search could not be queued.`;
  return `${name} search failed.${item.partial ? ' Some results were saved.' : ''}`;
}

export function HealthAlerts({
  health,
  stale,
}: {
  health: Health | null;
  stale: boolean;
}) {
  if (stale)
    return (
      <div className="operational-alerts">
        <div className="operational-alert">
          <p role="alert">Could not refresh listings. Retrying…</p>
        </div>
        <div className="operational-alert">
          <p>Service health cannot be checked.</p>
        </div>
      </div>
    );
  if (!health) return null;
  const messages: string[] = [];
  if (health.redis === 'unavailable')
    messages.push(
      'Redis is unavailable or not ready. Check the Redis connection; workers and the scheduler cannot operate normally until it recovers.',
    );
  if (health.scheduler === 'unavailable' && health.redis !== 'unavailable')
    messages.push(
      'Scheduler is not ready or has not reported recently. Check the process.',
    );
  if (health.workers === 'unavailable' && health.redis !== 'unavailable')
    messages.push(
      'Workers are not ready or have not reported recently. Check the process.',
    );
  if (!messages.length) return null;
  return (
    <div className="operational-alerts" role="status">
      {messages.map((message) => (
        <div className="operational-alert" key={message}>
          <p>{message}</p>
        </div>
      ))}
    </div>
  );
}

export function NotificationBell({
  notifications,
  onRead,
  onClear,
}: {
  notifications: Notification[];
  onRead: (boundary: number) => Promise<void>;
  onClear: (boundary: number) => Promise<void>;
}) {
  const [error, setError] = useState('');
  const [openBoundary, setOpenBoundary] = useState<number | null>(null);
  const boundary = notifications[0]?.id ?? 0;
  const unread = notifications.filter((item) => !item.read).length;
  async function perform(
    action: (boundary: number) => Promise<void>,
    target = boundary,
  ) {
    setError('');
    try {
      await action(target);
    } catch {
      setError('Could not update notifications. Try again.');
    }
  }
  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (!open) {
          setOpenBoundary(null);
          return;
        }
        setOpenBoundary(boundary);
        if (unread) void perform(onRead, boundary);
      }}
    >
      <Popover.Trigger
        className="button"
        aria-label={
          unread ? `Notifications, ${unread} unread` : 'Notifications'
        }
      >
        🔔{unread > 0 && <span aria-hidden="true"> {unread}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="notifications" sideOffset={8} align="end">
          <div className="notifications__header">
            <strong>Notifications</strong>
            {notifications.length > 0 && (
              <button
                type="button"
                className="button"
                onClick={() => {
                  const target = openBoundary ?? boundary;
                  setOpenBoundary(null);
                  void perform(onClear, target);
                }}
              >
                Clear all
              </button>
            )}
          </div>
          {error && <p role="alert">{error}</p>}
          {!notifications.length ? (
            <p>No notifications.</p>
          ) : (
            <ul>
              {notifications.map((item) => (
                <li key={item.id}>
                  <span>{notificationMessage(item)}</span>
                  <time dateTime={item.createdAt}>
                    {new Date(item.createdAt).toLocaleString()}
                  </time>
                  {!item.read && <span>Unread</span>}
                </li>
              ))}
            </ul>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
