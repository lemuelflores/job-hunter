import { createClient } from 'redis';

export async function checkRedisHealth(
  url = process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  timeoutMs = 1000,
): Promise<'ready' | 'unavailable'> {
  try {
    const client = createClient({
      url,
      socket: { connectTimeout: timeoutMs, reconnectStrategy: false },
    });
    let failed = false;
    client.on('error', () => {
      failed = true;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const check = client.connect().then(() => client.ping());
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Redis health check timed out')),
          timeoutMs,
        );
      });
      return (await Promise.race([check, timeout])) === 'PONG' && !failed
        ? 'ready'
        : 'unavailable';
    } finally {
      if (timer) clearTimeout(timer);
      if (client.isOpen) client.destroy();
    }
  } catch {
    return 'unavailable';
  }
}
