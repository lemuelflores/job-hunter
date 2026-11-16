import assert from 'node:assert/strict';
import test from 'node:test';
import { transitionAssessmentGate } from '../src/core/assessment-gate.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';

const running = {
  state: 'running',
  provider: 'chatgpt',
  failures: 0,
  enteredAt: 1000,
  cooldownUntil: 0,
  resetAt: null,
  lastError: '',
  lastClassification: null,
};
const policy = {
  baseMs: 10_000,
  maxDelayMs: 60_000,
  maxFailures: 2,
  maxMs: 90_000,
};

test('transient rate limits enter cooldown without shortening server delay', () => {
  const gate = transitionAssessmentGate(
    running,
    {
      type: 'rate_limit',
      classification: 'TRANSIENT',
      retryAfterMs: 30_000,
      error: 'Rate limited',
      now: 2000,
    },
    policy,
  );
  assert.equal(gate.state, 'cooling_down');
  assert.equal(gate.cooldownUntil, 32_000);
  assert.equal(gate.resetAt, 32_000);
});

test('a server delay longer than the automatic budget pauses immediately', () => {
  const gate = transitionAssessmentGate(
    running,
    {
      type: 'rate_limit',
      classification: 'UNKNOWN',
      retryAfterMs: 172_800_000,
      error: 'Rate limited',
      now: 2000,
    },
    policy,
  );
  assert.equal(gate.state, 'paused');
  assert.equal(gate.resetAt, 172_802_000);
});

test('invalid cooldown configuration is rejected before starting a worker', async () => {
  const { assessmentGatePolicy } = await import(
    '../src/infra/assessment-queue-gate.ts'
  );
  assert.throws(
    () => assessmentGatePolicy({ ASSESSMENT_COOLDOWN_BASE_MS: '0' }),
    /ASSESSMENT_COOLDOWN_BASE_MS/,
  );
});

test('a failed queue resume leaves a fresh manual recovery retryable', async () => {
  const { AssessmentQueueGate } = await import(
    '../src/infra/assessment-queue-gate.ts'
  );
  const store = new SqliteStore(':memory:');
  try {
    store.initializeAssessmentGate('chatgpt', 1000);
    store.transitionAssessmentGate(
      { type: 'pause', now: 2000, error: 'Sign in', resetAt: null },
      policy,
    );
    const gate = new AssessmentQueueGate({
      removeRateLimitKey: async () => {
        throw new Error('Redis unavailable');
      },
    });
    await assert.rejects(gate.resume(store), /Redis unavailable/);
    assert.equal(store.assessmentGate().resumeRequested, 0);
  } finally {
    store.close();
  }
});

test('an ordinary cooldown probe failure backs off and retains the item error', async (t) => {
  const { AssessmentQueueGate } = await import(
    '../src/infra/assessment-queue-gate.ts'
  );
  const log = t.mock.method(console, 'log', () => {});
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initializeAssessmentGate('chatgpt', now - 20_000);
  store.transitionAssessmentGate(
    {
      type: 'rate_limit',
      now: now - 10_000,
      error: 'Rate limited',
      classification: 'TRANSIENT',
      retryAfterMs: null,
    },
    policy,
  );
  const gate = new AssessmentQueueGate({
    pause: async () => {},
    removeRateLimitKey: async () => {},
    getRateLimitTtl: async () => 0,
    rateLimit: async () => {},
    isPaused: async () => false,
  });
  const error = new Error('HTTP 503');
  await assert.rejects(
    gate.run(store, async (hooks) => {
      await hooks.onBeforeRequest();
      throw error;
    }),
    (actual) => actual === error,
  );
  assert.equal(store.assessmentGate().state, 'cooling_down');
  assert.equal(store.assessmentGate().failures, 1);
  assert.ok(store.assessmentGate().cooldownUntil >= now + 20_000);
  const transition = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(transition.event, 'assessment_state_transition');
  assert.equal(transition.provider, 'chatgpt');
  assert.equal(transition.from_state, 'cooling_down');
  assert.equal(transition.to_state, 'cooling_down');
  assert.equal(transition.trigger, 'probe_error');
  assert.equal(transition.classify_429, null);
  assert.ok(transition.elapsed_ms >= 10_000);
});

test('manual recovery logs arming and the successful gate transition', async (t) => {
  const { AssessmentQueueGate } = await import(
    '../src/infra/assessment-queue-gate.ts'
  );
  const log = t.mock.method(console, 'log', () => {});
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  store.initializeAssessmentGate('chatgpt', now);
  store.transitionAssessmentGate(
    { type: 'pause', now, error: 'Sign in', resetAt: null },
    policy,
  );
  const gate = new AssessmentQueueGate({
    pause: async () => {},
    removeRateLimitKey: async () => {},
    isPaused: async () => false,
  });
  await gate.resume(store);
  await gate.run(store, async (hooks) => {
    const slot = await hooks.onBeforeRequest();
    assert.equal(
      store.finishAssessmentProbe(
        slot.probeToken,
        Date.now(),
        { type: 'success', now: Date.now() },
        policy,
      ),
      true,
    );
  });
  const events = log.mock.calls.map((call) => JSON.parse(call.arguments[0]));
  assert.deepEqual(
    events.map(({ from_state, to_state, trigger }) => ({
      from_state,
      to_state,
      trigger,
    })),
    [
      { from_state: 'paused', to_state: 'paused', trigger: 'manual_resume' },
      { from_state: 'paused', to_state: 'running', trigger: 'probe_completed' },
    ],
  );
});

test('second unsuccessful cooldown probe escalates to pause', () => {
  const cooling = {
    ...running,
    state: 'cooling_down',
    failures: 1,
    enteredAt: 1000,
  };
  const gate = transitionAssessmentGate(
    cooling,
    {
      type: 'rate_limit',
      classification: 'TRANSIENT',
      retryAfterMs: null,
      error: 'Rate limited',
      now: 20_000,
    },
    policy,
  );
  assert.equal(gate.state, 'paused');
  assert.equal(gate.failures, 2);
});

test('successful probe returns to running', () => {
  const gate = transitionAssessmentGate(
    { ...running, state: 'paused' },
    { type: 'success', now: 2000 },
    policy,
  );
  assert.equal(gate.state, 'running');
  assert.equal(gate.lastError, '');
});

test('gate survives reads and fences expired probe transitions', () => {
  const store = new SqliteStore(':memory:');
  try {
    store.initializeAssessmentGate('chatgpt', 1000);
    store.transitionAssessmentGate(
      { type: 'pause', now: 2000, error: 'Sign in', resetAt: null },
      policy,
    );
    store.requestAssessmentResume();
    assert.equal(
      store.acquireAssessmentSlot('chatgpt', 3000, 'probe-a').action,
      'run_probe',
    );
    assert.equal(
      store.finishAssessmentProbe(
        'probe-a',
        183_001,
        { type: 'success', now: 183_001 },
        policy,
      ),
      false,
    );
    assert.equal(store.assessmentGate().state, 'paused');
  } finally {
    store.close();
  }
});

test('an expired paused probe requires a fresh manual resume', () => {
  const store = new SqliteStore(':memory:');
  try {
    store.initializeAssessmentGate('chatgpt', 1000);
    store.transitionAssessmentGate(
      { type: 'pause', now: 2000, error: 'Sign in', resetAt: null },
      policy,
    );
    store.requestAssessmentResume();
    store.acquireAssessmentSlot('chatgpt', 3000, 'probe-a');
    store.expireAssessmentProbe(183_000, policy);
    assert.equal(store.assessmentGate().probeToken, null);
    assert.equal(store.assessmentGate().resumeRequested, 0);
    assert.equal(
      store.acquireAssessmentSlot('chatgpt', 183_001, 'probe-b').action,
      'defer_paused',
    );
  } finally {
    store.close();
  }
});

test('an expired cooldown probe backs off and a late result cannot change its replacement', () => {
  const store = new SqliteStore(':memory:');
  try {
    store.initializeAssessmentGate('chatgpt', 1000);
    store.transitionAssessmentGate(
      {
        type: 'rate_limit',
        classification: 'TRANSIENT',
        retryAfterMs: null,
        error: 'Rate limited',
        now: 2000,
      },
      { ...policy, maxMs: 1_000_000 },
    );
    assert.equal(
      store.acquireAssessmentSlot('chatgpt', 12_000, 'old').action,
      'run_probe',
    );
    assert.equal(
      store.expireAssessmentProbe(192_000, { ...policy, maxMs: 1_000_000 }),
      true,
    );
    assert.equal(store.assessmentGate().failures, 1);
    assert.equal(store.assessmentGate().state, 'cooling_down');
    const nextAt = store.assessmentGate().cooldownUntil;
    assert.equal(
      store.acquireAssessmentSlot('chatgpt', nextAt, 'new').action,
      'run_probe',
    );
    assert.equal(
      store.finishAssessmentProbe(
        'old',
        nextAt + 1,
        { type: 'success', now: nextAt + 1 },
        policy,
      ),
      false,
    );
    assert.equal(store.assessmentGate().probeToken, 'new');
  } finally {
    store.close();
  }
});

test('a failed manual probe stays paused despite a transient provider limit', () => {
  const gate = transitionAssessmentGate(
    { ...running, state: 'paused', resetAt: 50_000 },
    {
      type: 'rate_limit',
      classification: 'TRANSIENT',
      retryAfterMs: 15_000,
      error: 'Still limited',
      now: 3000,
    },
    policy,
  );
  assert.equal(gate.state, 'paused');
  assert.equal(gate.resetAt, 18_000);
});

test('switching providers fences late results from the previous provider', () => {
  const store = new SqliteStore(':memory:');
  try {
    store.initializeAssessmentGate('chatgpt', 1000);
    store.transitionAssessmentGate(
      { type: 'pause', now: 2000, error: 'Sign in', resetAt: null },
      policy,
    );
    store.requestAssessmentResume();
    store.acquireAssessmentSlot('chatgpt', 3000, 'old');
    store.initializeAssessmentGate('groq', 4000);
    assert.equal(
      store.finishAssessmentProbe(
        'old',
        5000,
        { type: 'pause', now: 5000, error: 'Old error', resetAt: null },
        policy,
      ),
      false,
    );
    assert.equal(store.assessmentGate().provider, 'groq');
    assert.equal(store.assessmentGate().state, 'running');
  } finally {
    store.close();
  }
});
