export type AssessmentProvider = 'chatgpt' | 'gemini' | 'groq';
export type AssessmentGateState = 'running' | 'cooling_down' | 'paused';
export type RateClassification = 'TRANSIENT' | 'HARD_LIMIT' | 'UNKNOWN';

export interface AssessmentGate {
  provider: AssessmentProvider;
  state: AssessmentGateState;
  failures: number;
  enteredAt: number;
  cooldownUntil: number;
  resetAt: number | null;
  lastError: string;
  lastClassification: RateClassification | null;
}

export interface AssessmentGatePolicy {
  baseMs: number;
  maxDelayMs: number;
  maxFailures: number;
  maxMs: number;
}

export type AssessmentGateEvent =
  | { type: 'success'; now: number }
  | { type: 'pause'; now: number; error: string; resetAt: number | null }
  | { type: 'probe_error'; now: number; error: string }
  | {
      type: 'rate_limit';
      now: number;
      error: string;
      classification: RateClassification;
      retryAfterMs: number | null;
    };

function resetTime(
  retry: number | null,
  wait: number,
  pause: boolean,
  now: number,
  max: number,
): number | null {
  if (retry !== null) return now + retry;
  return pause && wait > max ? now + wait : null;
}

export function transitionAssessmentGate(
  gate: AssessmentGate,
  event: AssessmentGateEvent,
  policy: AssessmentGatePolicy,
): AssessmentGate {
  if (event.type === 'success')
    return {
      ...gate,
      state: 'running',
      failures: 0,
      enteredAt: event.now,
      cooldownUntil: 0,
      resetAt: null,
      lastError: '',
      lastClassification: null,
    };
  if (event.type === 'pause')
    return {
      ...gate,
      state: 'paused',
      enteredAt: gate.state === 'paused' ? gate.enteredAt : event.now,
      cooldownUntil: 0,
      resetAt: event.resetAt,
      lastError: event.error,
      lastClassification: null,
    };
  const classification =
    event.type === 'rate_limit' ? event.classification : null;
  const retry = event.type === 'rate_limit' ? event.retryAfterMs : null;
  const failures = gate.state === 'cooling_down' ? gate.failures + 1 : 0;
  const enteredAt = gate.state === 'cooling_down' ? gate.enteredAt : event.now;
  const fallback = Math.min(policy.maxDelayMs, policy.baseMs * 2 ** failures);
  const wait = Math.max(fallback, retry ?? 0);
  const pause =
    gate.state === 'paused' ||
    classification === 'HARD_LIMIT' ||
    failures >= policy.maxFailures ||
    Math.max(0, event.now - enteredAt) + wait > policy.maxMs;
  return {
    ...gate,
    state: pause ? 'paused' : 'cooling_down',
    enteredAt: pause && gate.state !== 'paused' ? event.now : enteredAt,
    failures,
    cooldownUntil: pause ? 0 : event.now + wait,
    resetAt: resetTime(retry, wait, pause, event.now, policy.maxMs),
    lastError: event.error,
    lastClassification: classification,
  };
}
