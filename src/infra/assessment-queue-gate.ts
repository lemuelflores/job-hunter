import { randomUUID } from 'node:crypto';
import { type Queue, Worker } from 'bullmq';
import type {
  AssessmentGateEvent,
  AssessmentGatePolicy,
  AssessmentProvider,
} from '../core/assessment-gate.ts';
import {
  AuthenticationError,
  CandidateDocumentsError,
  RateLimitError,
} from '../integrations/llm/types.ts';
import type { AssessmentRequestHooks } from '../workflow/assess-job.ts';
import type { SqliteStore, StoredAssessmentGate } from './sqlite.ts';
import { deliveryEvent } from './worker-diagnostics.ts';

function logTransition(
  before: StoredAssessmentGate | null,
  after: StoredAssessmentGate,
  trigger: string,
  now: number,
): void {
  if (
    !before ||
    (before.state === after.state &&
      before.provider === after.provider &&
      before.failures === after.failures &&
      before.resumeRequested === after.resumeRequested &&
      before.probeToken === after.probeToken)
  )
    return;
  deliveryEvent({
    event: 'assessment_state_transition',
    provider: after.provider,
    from_state: before.state,
    to_state: after.state,
    trigger,
    classify_429: after.lastClassification,
    elapsed_ms: Math.max(0, now - before.enteredAt),
  });
}

export function assessmentGatePolicy(
  env: NodeJS.ProcessEnv,
): AssessmentGatePolicy {
  const value = (name: string, fallback: number): number => {
    if (env[name] === undefined) return fallback;
    const number = Number(env[name]);
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error(`Invalid ${name}`);
    return number;
  };
  return {
    baseMs: value('ASSESSMENT_COOLDOWN_BASE_MS', 10_000),
    maxDelayMs: value('ASSESSMENT_COOLDOWN_MAX_DELAY_MS', 60_000),
    maxFailures: value('ASSESSMENT_COOLDOWN_MAX_FAILURES', 2),
    maxMs: value('ASSESSMENT_COOLDOWN_MAX_MS', 90_000),
  };
}

function configuredProvider(): AssessmentProvider {
  const provider = process.env.MODEL_PROVIDER ?? 'chatgpt';
  if (provider === 'chatgpt' || provider === 'gemini' || provider === 'groq')
    return provider;
  throw new Error(`Invalid MODEL_PROVIDER: ${provider}`);
}

function gateFailure(
  error: unknown,
  now: number,
  deferred: boolean,
): AssessmentGateEvent {
  if (error instanceof RateLimitError)
    return {
      type: 'rate_limit',
      now,
      error: error.message,
      classification: error.classification,
      retryAfterMs: error.retryAfterMs,
    };
  if (deferred)
    return {
      type: 'pause',
      now,
      error: error instanceof Error ? error.message : 'Assessment unavailable',
      resetAt: null,
    };
  return { type: 'probe_error', now, error: 'Recovery test failed' };
}

export class AssessmentQueueGate {
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private readonly policy = assessmentGatePolicy(process.env);

  constructor(privateQueue: Queue) {
    this.queue = privateQueue;
  }
  private readonly queue: Queue;

  async start(store: SqliteStore): Promise<void> {
    await this.queue.setGlobalRateLimit(1_000_000_000, 1);
    await this.reconcile(store);
    this.timer = setInterval(() => {
      void this.reconcile(store).catch((error: unknown) =>
        console.error(`[worker] assessment: ${String(error)}`),
      );
    }, 5000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private refreshOwner(store: SqliteStore, now: number): void {
    const before = store.findAssessmentGate();
    store.initializeAssessmentGate(configuredProvider(), now);
    logTransition(before, store.assessmentGate(), 'provider_changed', now);
    const current = store.assessmentGate();
    if (store.expireAssessmentProbe(now, this.policy))
      logTransition(
        current,
        store.assessmentGate(),
        'probe_lease_expired',
        now,
      );
  }

  reconcile(store: SqliteStore, owner = true): Promise<void> {
    const apply = async () => {
      const now = Date.now();
      if (owner) this.refreshOwner(store, now);
      const gate = store.assessmentGate();
      if (
        (gate.probeToken && gate.probeLeaseUntil > now) ||
        (gate.state === 'paused' && !gate.resumeRequested)
      ) {
        await this.queue.pause();
        await this.queue.removeRateLimitKey();
        return;
      }
      if (gate.state === 'cooling_down' && now < gate.cooldownUntil) {
        const required = gate.cooldownUntil - now;
        if ((await this.queue.getRateLimitTtl(1_000_000_000)) < required - 50)
          await this.queue.rateLimit(required);
      } else {
        await this.queue.removeRateLimitKey();
      }
      if (await this.queue.isPaused()) await this.queue.resume();
    };
    const operation = this.chain.then(apply, apply);
    this.chain = operation;
    return operation;
  }

  async resume(store: SqliteStore): Promise<StoredAssessmentGate> {
    const before = store.assessmentGate();
    store.requestAssessmentResume();
    logTransition(before, store.assessmentGate(), 'manual_resume', Date.now());
    try {
      await this.reconcile(store, false);
    } catch (error) {
      if (!before.resumeRequested && !before.probeToken)
        store.cancelAssessmentResume();
      throw error;
    }
    return store.assessmentGate();
  }

  async run(
    store: SqliteStore,
    process: (
      hooks: AssessmentRequestHooks,
      signal: AbortSignal,
    ) => Promise<void>,
    parentSignal?: AbortSignal,
  ): Promise<void> {
    let token: string | null = null;
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    const signal = parentSignal
      ? AbortSignal.any([parentSignal, controller.signal])
      : controller.signal;
    const hooks: AssessmentRequestHooks = {
      onBeforeRequest: async () => {
        const slot = store.acquireAssessmentSlot(
          configuredProvider(),
          Date.now(),
          randomUUID(),
        );
        if (
          slot.action === 'defer_cooldown' ||
          slot.action === 'defer_paused'
        ) {
          try {
            await this.reconcile(store);
          } catch (error) {
            console.error('[worker] assessment reconciliation failed:', error);
          }
          throw Worker.RateLimitError();
        }
        if (slot.action === 'run_probe') {
          token = slot.token;
          await this.reconcile(store);
          timer = setInterval(() => {
            try {
              if (token && !store.renewAssessmentProbe(token, Date.now()))
                controller.abort(new Error('Assessment probe lease lost'));
            } catch (error) {
              controller.abort(
                new Error('Assessment probe lease renewal failed', {
                  cause: error,
                }),
              );
            }
          }, 60_000);
          timer.unref();
        }
        return { probeToken: token, now: Date.now, policy: this.policy };
      },
    };
    try {
      const before = store.assessmentGate();
      await process(hooks, signal);
      logTransition(
        before,
        store.assessmentGate(),
        'probe_completed',
        Date.now(),
      );
      await this.reconcile(store);
    } catch (error) {
      await this.handleFailure(store, error, token, controller.signal.aborted);
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  private async handleFailure(
    store: SqliteStore,
    error: unknown,
    token: string | null,
    leaseLost: boolean,
  ): Promise<never> {
    if (
      error instanceof Error &&
      error.message === Worker.RateLimitError().message
    )
      throw error;
    const deferred =
      error instanceof RateLimitError ||
      error instanceof AuthenticationError ||
      error instanceof CandidateDocumentsError ||
      leaseLost;
    const now = Date.now();
    const before = store.assessmentGate();
    const event = gateFailure(error, now, deferred);
    if (token) store.finishAssessmentProbe(token, now, event, this.policy);
    else if (deferred && store.assessmentGate().state === 'running')
      store.transitionAssessmentGate(event, this.policy);
    logTransition(before, store.assessmentGate(), event.type, now);
    try {
      await this.reconcile(store);
    } catch (reconcileError) {
      if (!deferred)
        throw new Error('Assessment queue reconciliation failed', {
          cause: reconcileError,
        });
      console.error(
        '[worker] assessment reconciliation failed:',
        reconcileError,
      );
    }
    if (deferred) throw Worker.RateLimitError();
    throw error;
  }
}
