import { randomUUID } from 'node:crypto';
import { createNodeRedisClient, Queue, RedisConnection, Worker } from 'bullmq';
import { createClient } from 'redis';
import { STAGES, type Stage } from '../core/stages.ts';
import type { GoogleAts } from '../entrypoints/compose.ts';
import type { AssessmentRequestHooks } from '../workflow/assess-job.ts';
import type { CrawlExtractors } from '../workflow/crawl.ts';
import {
  type DiscoveryDeliveryResult,
  DiscoveryPartialFailure,
} from '../workflow/discover.ts';
import { enqueueMissingStages } from '../workflow/enqueue.ts';
import { runStaleCheck } from '../workflow/stale-check.ts';
import { AssessmentQueueGate } from './assessment-queue-gate.ts';
import type { SqliteStore } from './sqlite.ts';
import {
  deliveryEvent,
  diagnosticError,
  safeUrl,
} from './worker-diagnostics.ts';

RedisConnection.clientFactory = (options) => {
  const producer = options.enableOfflineQueue === false;
  let connected = false;
  const client = createClient({
    url: options.url,
    disableOfflineQueue: producer,
    socket: {
      connectTimeout: 5000,
    },
  });
  client.on('ready', () => {
    connected = true;
  });
  const connection = createNodeRedisClient(client);
  if (producer)
    client.once('error', () => {
      // End failed startup so BullMQ's readiness wait rejects instead of hanging.
      if (!connected) connection.disconnect();
    });
  return connection;
};

export type DiscoverySource = 'google' | 'freehire';
export type DiscoveryTarget = GoogleAts | 'freehire';
export const GOOGLE_DISCOVERY_CONCURRENCY = 5;

function isGoogleAts(value: unknown): value is GoogleAts {
  return typeof value === 'string' && value.trim().length > 0;
}

function discoveryAts(
  source: DiscoverySource,
  payload: unknown,
): GoogleAts | undefined {
  if (source !== 'google') return undefined;
  const candidate =
    typeof payload === 'object' && payload !== null && 'ats' in payload
      ? payload.ats
      : undefined;
  return isGoogleAts(candidate) ? candidate : undefined;
}

function discoveryFailureEvent(
  error: unknown,
  attempt: number,
  attemptLimit: number,
) {
  const partial = error instanceof DiscoveryPartialFailure;
  return {
    outcome: partial ? 'discovery_partial_failure' : 'discovery_failed',
    delivery_outcome: attempt < attemptLimit ? 'retrying' : 'exhausted',
    ...(partial ? error.result : {}),
    error: diagnosticError(error),
  };
}

function stageState(store: SqliteStore, id: number, stage: Stage) {
  if (!Number.isSafeInteger(id) || id < 1) return 'missing';
  return store.stages(id).find((s) => s.stage === stage)?.state ?? 'missing';
}

function reviewOutcome(before: string, after: string) {
  if (after === before) return 'skipped';
  if (after === 'terminal') return 'terminal_crawl';
  if (after === 'complete') return 'checkpoint_saved';
  return 'skipped';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRateLimitDeferral(error: unknown): boolean {
  return (
    error instanceof Error && error.message === Worker.RateLimitError().message
  );
}

function listingIdentity(store: SqliteStore, id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return {};
  const listing = store.deliveryListing(id);
  return { listing_id: id, ...(listing ? { url: safeUrl(listing.url) } : {}) };
}

export class DiscoveryQueue {
  readonly queue: Queue;
  readonly source: DiscoverySource;
  readonly name: DiscoverySource;
  readonly url: string;
  readonly prefix: string;

  constructor(
    source: DiscoverySource,
    url = process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    prefix = 'job-hunter-v2',
  ) {
    this.source = source;
    this.name = source;
    this.url = url;
    this.prefix = prefix;
    this.queue = new Queue(this.name, {
      prefix,
      connection: { url, enableOfflineQueue: false },
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: 20,
      },
    });
    this.queue.on('error', (error) =>
      console.error(`[queue] ${this.name}: ${error.message}`),
    );
  }

  async enqueue(ats?: GoogleAts) {
    if (this.source === 'google') {
      if (!isGoogleAts(ats))
        throw new Error(`Invalid Google ATS target: ${String(ats)}`);
      return this.queue.add(ats, { ats }, { deduplication: { id: ats } });
    }
    return this.queue.add(this.name, {}, { deduplication: { id: this.name } });
  }

  async startWorker(
    discover:
      | ((ats: GoogleAts) => Promise<void>)
      | ((ats: GoogleAts) => Promise<DiscoveryDeliveryResult>)
      | (() => Promise<void>)
      | (() => Promise<DiscoveryDeliveryResult>),
  ) {
    const concurrency =
      this.source === 'google' ? GOOGLE_DISCOVERY_CONCURRENCY : 1;
    await this.queue.setGlobalConcurrency(concurrency);
    const worker = new Worker(
      this.name,
      async (task) => {
        const ats = discoveryAts(this.source, task.data);
        const identity = {
          source: this.source,
          worker: ats ?? this.name,
          ...(ats ? { ats } : {}),
          delivery_id: task.id,
          attempt: task.attemptsMade + 1,
          attempt_limit: task.opts.attempts ?? 1,
        };
        const started = performance.now();
        deliveryEvent({ event: 'delivery_started', ...identity });
        try {
          if (this.source === 'google' && !ats) {
            throw new Error(
              `Invalid Google ATS target: ${String(task.data?.ats)}`,
            );
          }
          const result = await discover(ats as GoogleAts);
          deliveryEvent({
            event: 'delivery_finished',
            ...identity,
            elapsed_ms: Math.round(performance.now() - started),
            outcome: 'discovery_complete',
            ...result,
          });
        } catch (error) {
          deliveryEvent({
            event: 'delivery_finished',
            ...identity,
            elapsed_ms: Math.round(performance.now() - started),
            ...discoveryFailureEvent(
              error,
              identity.attempt,
              identity.attempt_limit,
            ),
          });
          throw error;
        }
      },
      {
        prefix: this.prefix,
        connection: { url: this.url },
        concurrency,
        name: this.name,
      },
    );
    worker.on('error', (error) =>
      console.error(`[worker] ${this.name}: ${error.message}`),
    );
    return worker;
  }

  async close() {
    await this.queue.close();
  }
}

export class ReviewQueues {
  private assessmentGate: AssessmentQueueGate;
  readonly queues: Record<Stage, Queue>;
  readonly stale: Queue;
  readonly url: string;
  readonly prefix: string;

  constructor(
    url = process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    prefix = 'job-hunter-v2',
  ) {
    this.url = url;
    this.prefix = prefix;
    this.stale = new Queue('stale-check', {
      prefix,
      connection: { url, enableOfflineQueue: false },
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 20 },
    });
    this.stale.on('error', (error) =>
      console.error(`[queue] stale-check: ${error.message}`),
    );
    this.queues = Object.fromEntries(
      STAGES.map((stage) => {
        const queue = new Queue(stage, {
          prefix,
          connection: { url, enableOfflineQueue: false },
          defaultJobOptions: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 60_000 },
            removeOnComplete: true,
            removeOnFail: false,
          },
        });
        queue.on('error', (error) =>
          console.error(`[queue] ${stage}: ${error.message}`),
        );
        return [stage, queue];
      }),
    ) as Record<Stage, Queue>;
    this.assessmentGate = new AssessmentQueueGate(this.queues.assessment);
  }

  async startWorker(
    store: SqliteStore,
    stage: Stage,
    process: (
      id: number,
      hooks?: AssessmentRequestHooks,
      signal?: AbortSignal,
    ) => Promise<void>,
    signal?: AbortSignal,
  ) {
    const concurrency = stage === 'crawl' ? 2 : 1;
    await this.queues[stage].setGlobalConcurrency(concurrency);
    if (stage === 'assessment') await this.assessmentGate.start(store);
    const worker = new Worker(
      stage,
      async (task) => {
        const id = task.data.id;
        const valid = Number.isSafeInteger(id) && id > 0;
        const before = stageState(store, id, stage);
        const identity = {
          stage,
          delivery_id: task.id,
          attempt: task.attemptsMade + 1,
          attempt_limit: task.opts.attempts ?? 3,
          ...listingIdentity(store, id),
        };
        const started = performance.now();
        deliveryEvent({ event: 'delivery_started', ...identity });
        try {
          if (!valid) throw new Error('Invalid listing ID');
          signal?.throwIfAborted();
          if (stage === 'assessment')
            await this.assessmentGate.run(
              store,
              (hooks, requestSignal) => process(id, hooks, requestSignal),
              signal,
            );
          else await process(id);
          const after = stageState(store, id, stage);
          deliveryEvent({
            event: 'delivery_finished',
            ...identity,
            elapsed_ms: Math.round(performance.now() - started),
            outcome: reviewOutcome(before, after),
            stage_state: after,
          });
        } catch (error) {
          if (isRateLimitDeferral(error)) throw error;
          if (valid)
            store.failStage(
              id,
              stage,
              errorMessage(error),
              task.attemptsMade + 1 >= (task.opts.attempts ?? 3),
            );
          deliveryEvent({
            event: 'delivery_finished',
            ...identity,
            elapsed_ms: Math.round(performance.now() - started),
            outcome:
              identity.attempt < identity.attempt_limit
                ? 'retrying'
                : 'exhausted',
            stage_state: stageState(store, id, stage),
            error: diagnosticError(error),
          });
          throw error;
        }
      },
      {
        prefix: this.prefix,
        connection: { url: this.url },
        concurrency,
        ...(stage === 'assessment'
          ? { limiter: { max: 1_000_000_000, duration: 1 } }
          : {}),
      },
    );
    worker.on('error', (error) =>
      console.error(`[worker] ${stage}: ${error.message}`),
    );
    if (stage === 'assessment')
      worker.on('closed', () => this.assessmentGate.stop());
    worker.on('failed', (task) => {
      if (task)
        void this.syncFailures(store, task.data.id).catch((failure) =>
          console.error(
            `[worker] Cannot save queue failure: ${failure instanceof Error ? failure.message : String(failure)}`,
          ),
        );
    });
    return worker;
  }

  async resumeAssessment(store: SqliteStore) {
    const before = store.assessmentGate();
    const gate = await this.assessmentGate.resume(store);
    try {
      if (
        gate.state === 'paused' &&
        gate.resumeRequested &&
        (await this.queues.assessment.getWaitingCount()) === 0
      ) {
        const pending = store
          .unfinished()
          .find((job) => store.needsStage(job.id, 'assessment'));
        if (pending)
          await this.scheduleListing(store, pending.id, 'assessment');
      }
    } catch (error) {
      if (!before.resumeRequested && !before.probeToken)
        store.cancelAssessmentResume();
      throw error;
    }
    return gate;
  }

  async startStaleWorker(store: SqliteStore, extractors: CrawlExtractors) {
    await this.stale.setGlobalConcurrency(1);
    await this.stale.upsertJobScheduler(
      'daily-stale-check',
      { every: 5_000 },
      {
        name: 'stale-check',
        data: {},
        opts: { removeOnComplete: true, removeOnFail: 20 },
      },
    );
    const worker = new Worker(
      'stale-check',
      async (task) => {
        const started = performance.now();
        deliveryEvent({
          event: 'delivery_started',
          worker: 'stale-check',
          delivery_id: task.id,
        });
        try {
          const result = await runStaleCheck({
            store,
            extractors,
            now: Date.now,
            token: randomUUID(),
          });
          deliveryEvent({
            event: 'delivery_finished',
            worker: 'stale-check',
            delivery_id: task.id,
            elapsed_ms: Math.round(performance.now() - started),
            outcome: result?.kind ?? 'idle',
          });
        } catch (error) {
          deliveryEvent({
            event: 'delivery_finished',
            worker: 'stale-check',
            delivery_id: task.id,
            elapsed_ms: Math.round(performance.now() - started),
            outcome: 'failed',
            error: diagnosticError(error),
          });
          throw error;
        }
      },
      { prefix: this.prefix, connection: { url: this.url }, concurrency: 1 },
    );
    worker.on('error', (error) =>
      console.error(`[worker] stale-check: ${error.message}`),
    );
    return worker;
  }

  async enqueue(stage: Stage, id: number) {
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid listing ID');
    return this.queues[stage].add(stage, { id }, { jobId: `listing-${id}` });
  }

  async syncFailures(store: SqliteStore, id: number) {
    for (const { stage, generation } of store.stages(id)) {
      if (stage !== 'crawl' && stage !== 'assessment') continue;
      const task = await this.queues[stage].getJob(`listing-${id}`);
      if (
        stage === 'assessment' &&
        task?.failedReason === Worker.RateLimitError().message
      )
        continue;
      if (task && (await task.getState()) === 'failed')
        store.failStage(
          id,
          stage,
          task.failedReason || 'Queue task failed',
          true,
          generation,
        );
    }
  }

  async scheduleListing(store: SqliteStore, id: number, only?: Stage) {
    await this.syncFailures(store, id);
    await enqueueMissingStages(
      store,
      id,
      async (stage, id) => {
        await this.enqueue(stage, id);
      },
      only,
    );
  }

  async repair(store: SqliteStore, only?: Stage) {
    const jobs = store.unfinished();
    for (const job of jobs) await this.scheduleListing(store, job.id, only);
    return jobs.length;
  }

  async reassess(store: SqliteStore, id: number) {
    const task = await this.queues.assessment.getJob(`listing-${id}`);
    if (task && (await task.getState()) !== 'completed')
      throw new Error('Assessment task is still queued or active');
    if (task) await task.remove();
    store.queueReassessment(id);
    try {
      await this.enqueue('assessment', id);
    } catch (error) {
      throw new Error(
        'Assessment delivery failed; run repair --stage assessment',
        { cause: error },
      );
    }
  }

  async retry(store: SqliteStore, stage: Stage, id: number) {
    await this.syncFailures(store, id);
    const job = store.getJob(id);
    if (job?.status !== 'active') throw new Error('Listing is not active');
    if (
      !store.stages(id).some((s) => s.stage === stage && s.state === 'failed')
    )
      throw new Error('Stage is not failed');
    const task = await this.queues[stage].getJob(`listing-${id}`);
    if (task && (await task.getState()) !== 'failed')
      throw new Error('Task is still queued or active');
    // Remove old delivery before reset; generation guards in-flight failure reads.
    if (task) await task.remove();
    store.resetStage(id, stage);
    // A failed enqueue leaves pending work that explicit repair can restore.
    await this.enqueue(stage, id);
  }

  async close() {
    await Promise.all(
      [...Object.values(this.queues), this.stale].map((queue) => queue.close()),
    );
  }
}
