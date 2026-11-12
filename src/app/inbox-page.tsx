import { resolve } from 'node:path';
import { notFound, redirect } from 'next/navigation.js';
import { SqliteStore } from '../infra/sqlite.ts';
import { LiveInbox } from './live-inbox.tsx';
import { filteredInbox } from './review-data.ts';
import type { ReviewLoadState } from './review-inbox.tsx';

export function InboxPage({
  id,
  query = '',
}: {
  id: number | null;
  query?: string;
}) {
  let state: ReviewLoadState;
  let missing = false;
  try {
    const store = new SqliteStore(
      resolve(
        /* turbopackIgnore: true */ process.env.JOB_HUNTER_DB_PATH ??
          'jobs.sqlite',
      ),
    );
    try {
      missing = id !== null && !store.getJob(id);
      state = {
        status: 'ready',
        ...filteredInbox(store, new URLSearchParams(query), id),
      };
    } finally {
      store.close();
    }
  } catch {
    state = { status: 'error' };
  }
  if (missing) notFound();
  if (id === null && state.status === 'ready') {
    const first = state.listings.find((item) => item.reviewStatus === 'active');
    if (first) redirect(`/${first.id}${query ? `?${query}` : ''}`);
  }
  return <LiveInbox initialState={state} initialNow={Date.now()} />;
}
