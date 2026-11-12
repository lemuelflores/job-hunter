import type { SqliteStore } from '../infra/sqlite.ts';

export function startHeartbeat(
  role: 'workers' | 'scheduler',
  getStore: () => Promise<SqliteStore>,
  connections: Promise<{ status: string }>[],
  isReady: () => boolean,
): () => Promise<void> {
  const clients: Array<{ status: string } | undefined> = connections.map(
    () => undefined,
  );
  let pending: Promise<void> | undefined;
  let dirty = false;
  let stopped = false;
  const beat = () => {
    if (stopped) return;
    if (pending) {
      dirty = true;
      return;
    }
    pending = getStore()
      .then((store) => {
        store.recordHeartbeat(
          role,
          Date.now(),
          isReady(),
          clients.every((client) => client?.status === 'ready'),
        );
      })
      .catch((error) => {
        console.error(`[health] Cannot persist ${role} heartbeat:`, error);
      })
      .finally(() => {
        pending = undefined;
        if (dirty && !stopped) {
          dirty = false;
          beat();
        }
      });
  };
  for (const [index, connection] of connections.entries()) {
    void connection.then(
      (client) => {
        clients[index] = client;
        beat();
      },
      (error) => {
        console.error(
          `[health] Cannot observe ${role} Redis connection:`,
          error,
        );
      },
    );
  }
  beat();
  const timer = setInterval(beat, 10_000);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
