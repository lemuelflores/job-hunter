import cron, { type ScheduledTask } from 'node-cron';
import type { DiscoveryQueue } from '../infra/bullmq.ts';
import { deliveryEvent, diagnosticError } from '../infra/worker-diagnostics.ts';
import { GOOGLE_ATS, type GoogleAts } from './compose.ts';

export interface DiscoverySchedules {
  google?: DiscoveryQueue;
  freehire?: DiscoveryQueue;
  googleCron?: string;
  freehireCron?: string;
  onEnqueueFailure?: (
    source: 'google' | 'freehire',
    target: string,
  ) => Promise<void>;
  onStarted?: (isReady: () => boolean) => () => Promise<void>;
}

export async function startDiscoveryScheduler(
  options: DiscoverySchedules,
): Promise<void> {
  const googleCron =
    options.googleCron ?? process.env.GOOGLE_CRON ?? '0 * * * *';
  const freehireCron =
    options.freehireCron ?? process.env.FREEHIRE_CRON ?? '*/15 * * * *';
  if (options.google && !cron.validate(googleCron))
    throw new Error('Invalid GOOGLE_CRON schedule');
  if (options.freehire && !cron.validate(freehireCron))
    throw new Error('Invalid FREEHIRE_CRON schedule');
  const tasks: ScheduledTask[] = [];
  let stopHeartbeat: (() => Promise<void>) | undefined;
  const active = new Set<Promise<void>>();
  const stopController = new AbortController();
  const stop = () => stopController.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    for (const [queue, expression] of [
      [options.google, googleCron],
      [options.freehire, freehireCron],
    ] as const) {
      if (!queue) continue;
      const targets =
        queue.source === 'google' ? GOOGLE_ATS : (['freehire'] as const);
      const task = cron.schedule(
        expression,
        (context) => {
          const scheduled_at = context.date.toISOString();
          const works = targets.map((target) => {
            const identity = {
              source: queue.source,
              worker: target,
              ...(queue.source === 'google' ? { ats: target } : {}),
              scheduled_at,
            };
            const started = performance.now();
            deliveryEvent({ event: 'scheduler_enqueue_started', ...identity });
            const enqueuePromise =
              queue.source === 'google'
                ? queue.enqueue(target as GoogleAts)
                : queue.enqueue();
            const work = enqueuePromise.then(
              (task) => {
                deliveryEvent({
                  event: 'scheduler_enqueue_finished',
                  ...identity,
                  elapsed_ms: Math.round(performance.now() - started),
                  outcome: 'submitted',
                  delivery_id: task.id,
                });
              },
              async (error) => {
                deliveryEvent({
                  event: 'scheduler_enqueue_finished',
                  ...identity,
                  elapsed_ms: Math.round(performance.now() - started),
                  outcome: 'failed',
                  recovery: 'next_scheduled_tick',
                  error: diagnosticError(error),
                });
                try {
                  await options.onEnqueueFailure?.(queue.source, target);
                } catch (reportError) {
                  console.error(
                    '[notifications] Could not report scheduled search failure:',
                    reportError,
                  );
                }
              },
            );
            active.add(work);
            void work.finally(() => active.delete(work));
            return work;
          });
          return Promise.all(works);
        },
        { noOverlap: true, timezone: 'UTC' },
      );
      tasks.push(task);
      task.on('execution:overlap', (context) => {
        deliveryEvent({
          event: 'scheduler_tick_skipped',
          source: queue.source,
          worker: queue.name,
          scheduled_at: context.date.toISOString(),
          reason: 'enqueue_in_progress',
        });
      });
      deliveryEvent({
        event: 'scheduler_scheduled',
        source: queue.source,
        worker: queue.name,
        cron: expression,
        timezone: 'UTC',
      });
    }
    if (!tasks.length) throw new Error('No discovery sources enabled');
    stopHeartbeat = options.onStarted?.(() =>
      tasks.every(
        (task) =>
          task.getStatus() !== 'stopped' && task.getStatus() !== 'destroyed',
      ),
    );
    deliveryEvent({ event: 'scheduler_ready', source_count: tasks.length });
    if (!stopController.signal.aborted)
      await new Promise<void>((done) =>
        stopController.signal.addEventListener('abort', () => done(), {
          once: true,
        }),
      );
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await stopHeartbeat?.();
    deliveryEvent({
      event: 'scheduler_draining',
      active_enqueues: active.size,
    });
    await Promise.all(tasks.map((task) => task.destroy()));
    await Promise.all(active);
    deliveryEvent({ event: 'scheduler_stopped' });
  }
}
