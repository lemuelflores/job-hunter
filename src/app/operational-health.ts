interface Heartbeat {
  role: 'workers' | 'scheduler';
  updatedAt: number;
  ready: boolean;
  redisReady: boolean;
}

type HealthState = 'unknown' | 'ready' | 'unavailable' | 'disabled';

export function operationalHealth(
  heartbeats: Heartbeat[],
  now: number,
  startedAt: number,
  schedulerExpected: boolean | null = true,
): {
  workers: HealthState;
  scheduler: HealthState;
  redis: HealthState;
} {
  const relevant = heartbeats.filter(
    (entry) => entry.role !== 'scheduler' || schedulerExpected === true,
  );
  const fresh = relevant.filter(
    (entry) => entry.updatedAt <= now && now - entry.updatedAt < 30_000,
  );
  const role = (name: Heartbeat['role']): HealthState => {
    const entry = fresh.find((heartbeat) => heartbeat.role === name);
    if (entry) return entry.ready ? 'ready' : 'unavailable';
    if (heartbeats.some((heartbeat) => heartbeat.role === name))
      return 'unavailable';
    return now - startedAt < 30_000 ? 'unknown' : 'unavailable';
  };
  return {
    workers: role('workers'),
    scheduler:
      schedulerExpected === null
        ? 'unknown'
        : schedulerExpected
          ? role('scheduler')
          : 'disabled',
    redis: !fresh.length
      ? 'unknown'
      : fresh.every((entry) => entry.redisReady)
        ? 'ready'
        : 'unavailable',
  };
}
