import type { SqliteStore } from '../infra/sqlite.ts';
import type { SearchListings } from '../integrations/search/types.ts';
import { DiscoveryPartialFailure } from '../workflow/discover.ts';

export function reportNotification(
  store: SqliteStore,
  kind: 'search_failed' | 'scheduler_enqueue_failed',
  source: 'google' | 'freehire',
  target: string,
  partial: boolean,
): void {
  try {
    store.addNotification({
      kind,
      source,
      target,
      partial,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      '[notifications] Could not persist operational failure:',
      error,
    );
  }
}

export async function reportDiscovery<T>(
  store: SqliteStore,
  source: 'google' | 'freehire',
  target: string,
  search: SearchListings,
  run: (search: SearchListings) => Promise<T>,
): Promise<T> {
  let failed = false;
  let found = 0;
  const monitored: SearchListings = async () => {
    try {
      const result = await search();
      failed = result.failures.length > 0;
      found = result.discoveries.length;
      return result;
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  try {
    return await run(monitored);
  } catch (error) {
    if (failed)
      reportNotification(
        store,
        'search_failed',
        source,
        target,
        error instanceof DiscoveryPartialFailure && found > 0,
      );
    throw error;
  }
}
