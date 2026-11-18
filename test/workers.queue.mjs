import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Queue, Worker } from 'bullmq';
import { main } from '../src/entrypoints/cli.ts';
import { createLlm, GOOGLE_ATS } from '../src/entrypoints/compose.ts';
import { startDiscoveryScheduler } from '../src/entrypoints/scheduler.ts';
import {
  startAssessmentWorker,
  startCrawlWorker,
  startFreehireWorker,
  startGoogleWorker,
} from '../src/entrypoints/workers.ts';
import { DiscoveryQueue, ReviewQueues } from '../src/infra/bullmq.ts';
import { SqliteStore } from '../src/infra/sqlite.ts';
import {
  CandidateDocumentsError,
  RateLimitError,
} from '../src/integrations/llm/types.ts';
import { reviewJobs } from '../src/workflow/review-jobs.ts';
import {
  assessment,
  externalFixture,
  profile,
  result,
  stages,
  stream,
} from './fixtures/workflow.mjs';

async function until(check, description = 'worker outcome') {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`);
    await delay(20);
  }
}

test('queue dispatch, recovery and process lifecycle', {
  timeout: 120_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'job-workers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const redisUrl = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6380';
  const run = randomUUID();
  let sequence = 0;

  function fixture(t, respond) {
    const prefix = `workers-${run}-${++sequence}`;
    const path = join(root, `${prefix}.sqlite`);
    const store = new SqliteStore(path);
    const queues = new ReviewQueues(redisUrl, prefix);
    const google = new DiscoveryQueue('google', redisUrl, prefix);
    const freehire = new DiscoveryQueue('freehire', redisUrl, prefix);
    // Exhaust delivery once; test our bookkeeping, not BullMQ's retry engine.
    for (const queue of Object.values(queues.queues))
      queue.jobsOpts.attempts = 1;
    const external = externalFixture(t, respond);
    const workers = [];
    const runningStages = new Set();
    const releases = [];
    const output = [];
    t.mock.method(console, 'log', (message) =>
      output.push(JSON.parse(message)),
    );
    const f = {
      path,
      store,
      queues,
      google,
      freehire,
      ...external,
      releases,
      output,
      async start(selected = stages) {
        for (const stage of selected) {
          runningStages.add(stage === 'google' ? google.name : stage);
          switch (stage) {
            case 'google':
              workers.push(
                await startGoogleWorker(store, queues, google, profile),
              );
              break;
            case 'freehire':
              workers.push(
                await startFreehireWorker(store, queues, freehire, {
                  ...profile.freehire,
                  enabled: true,
                }),
              );
              break;
            case 'crawl':
              workers.push(await startCrawlWorker(store, queues));
              break;
            case 'assessment':
              workers.push(
                await startAssessmentWorker(
                  store,
                  queues,
                  async () => ({
                    cv: 'Candidate CV',
                    profile: 'Candidate profile',
                  }),
                  external.llm.assess,
                ),
              );
              break;
            default:
              assert.fail(`Unexpected stage: ${stage}`);
          }
        }
      },
      async idle() {
        await until(async () => {
          const counts = await Promise.all(
            [google.queue, freehire.queue, ...Object.values(queues.queues)]
              .filter((queue) => runningStages.has(queue.name))
              .map((queue) => queue.getJobCounts('active', 'wait', 'delayed')),
          );
          return counts.every((c) => !c.active && !c.wait && !c.delayed);
        }, 'workers to settle');
      },
      async stop() {
        await Promise.all(workers.splice(0).map((worker) => worker.close()));
        runningStages.clear();
      },
    };
    t.after(async () => {
      for (const release of releases) await release();
      await f.stop();
      await Promise.all(
        [
          google.queue,
          freehire.queue,
          ...Object.values(queues.queues),
          queues.stale,
        ].map((queue) => queue.obliterate({ force: true })),
      );
      await Promise.all([queues.close(), google.close(), freehire.close()]);
      store.close();
    });
    return f;
  }

  await t.test(
    'hard provider limit preserves waiting assessments until recovery',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([1, 2, 3, 4, 5, 6].map(result));
      for (const id of [1, 2, 3, 4, 5]) {
        f.store.saveListingText(id, 'Full description');
        f.store.activateAssessment(id);
        await f.queues.enqueue('assessment', id);
      }
      f.store.saveListingText(6, 'Full description');
      f.store.activateAssessment(6);
      await f.queues.queues.assessment.add(
        'assessment',
        { id: 6 },
        { jobId: 'listing-6', delay: 60_000 },
      );
      let calls = 0;
      const worker = await startAssessmentWorker(
        f.store,
        f.queues,
        async () => ({ cv: 'cv', profile: 'profile' }),
        async () => {
          calls++;
          if (calls === 1)
            throw new RateLimitError('Plan limit reached', 'HARD_LIMIT');
          return assessment;
        },
      );
      try {
        await until(
          () => f.store.assessmentGate().state === 'paused',
          'assessment gate to pause',
        );
        assert.equal(calls, 1);
        assert.equal(
          f.store.stages(1).find((stage) => stage.stage === 'assessment').state,
          'pending',
        );
        const task = await f.queues.queues.assessment.getJob('listing-1');
        assert.equal(task.attemptsMade, 0);
        await f.queues.resumeAssessment(f.store);
        await until(
          () => f.store.getAssessment(5),
          'assessment backlog to complete',
        );
        assert.equal(f.store.assessmentGate().state, 'running');
        const delayed = await f.queues.queues.assessment.getJob('listing-6');
        assert.equal(await delayed.getState(), 'delayed');
        assert.equal(delayed.attemptsMade, 0);
        assert.equal(f.store.getAssessment(6), undefined);
      } finally {
        await worker.close();
      }
    },
  );

  await t.test(
    'a paused gate survives worker restart and concurrent resumes admit one probe',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([1, 2].map(result));
      for (const id of [1, 2]) {
        f.store.saveListingText(id, 'Full description');
        f.store.activateAssessment(id);
        await f.queues.enqueue('assessment', id);
      }
      let calls = 0;
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      const assess = async () => {
        calls++;
        if (calls === 1)
          throw new RateLimitError('Plan limit reached', 'HARD_LIMIT');
        if (calls === 2) await held;
        return assessment;
      };
      const start = () =>
        startAssessmentWorker(
          f.store,
          f.queues,
          async () => ({ cv: 'cv', profile: 'profile' }),
          assess,
        );
      let worker = await start();
      try {
        await until(() => f.store.assessmentGate().state === 'paused');
        await worker.close();
        worker = await start();
        assert.equal(calls, 1);
        await Promise.all([
          f.queues.resumeAssessment(f.store),
          f.queues.resumeAssessment(f.store),
        ]);
        await until(
          () => Boolean(f.store.assessmentGate().probeToken) && calls === 2,
        );
        assert.equal(calls, 2);
        assert.equal(f.store.assessmentGate().state, 'paused');
        release();
        await until(() => Boolean(f.store.getAssessment(2)));
        assert.equal(f.store.assessmentGate().state, 'running');
      } finally {
        release();
        await worker.close();
      }
    },
  );

  await t.test(
    'a queue read failure leaves manual recovery retryable',
    async (t) => {
      const f = fixture(t);
      f.store.initializeAssessmentGate('chatgpt', Date.now());
      f.store.transitionAssessmentGate(
        { type: 'pause', now: Date.now(), error: 'Sign in', resetAt: null },
        {
          baseMs: 10_000,
          maxDelayMs: 60_000,
          maxFailures: 2,
          maxMs: 90_000,
        },
      );
      t.mock.method(f.queues.queues.assessment, 'getWaitingCount', async () => {
        throw new Error('Redis unavailable');
      });
      await assert.rejects(
        f.queues.resumeAssessment(f.store),
        /Redis unavailable/,
      );
      assert.equal(f.store.assessmentGate().resumeRequested, 0);
    },
  );

  await t.test(
    'failure reconciliation ignores assessment deferral markers',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Full description');
      f.store.activateAssessment(1);
      t.mock.method(f.queues.queues.assessment, 'getJob', async () => ({
        getState: async () => 'failed',
        failedReason: Worker.RateLimitError().message,
      }));
      await f.queues.syncFailures(f.store, 1);
      assert.equal(
        f.store.stages(1).find((stage) => stage.stage === 'assessment').state,
        'pending',
      );
    },
  );

  await t.test(
    'missing candidate documents pause without consuming an attempt',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Full description');
      f.store.activateAssessment(1);
      await f.queues.enqueue('assessment', 1);
      const worker = await startAssessmentWorker(
        f.store,
        f.queues,
        async () => {
          throw new CandidateDocumentsError('Cannot read CV');
        },
        async () => assert.fail('unexpected model request'),
      );
      try {
        await until(() => f.store.assessmentGate().state === 'paused');
        const task = await f.queues.queues.assessment.getJob('listing-1');
        await until(async () => (await task.getState()) !== 'active');
        const deferred = await f.queues.queues.assessment.getJob('listing-1');
        assert.equal(deferred.attemptsMade, 0);
        assert.equal(
          f.store.stages(1).find((stage) => stage.stage === 'assessment').state,
          'pending',
        );
      } finally {
        await worker.close();
      }
    },
  );

  await t.test(
    'a cooldown remains enforced across worker restart',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Full description');
      f.store.activateAssessment(1);
      await f.queues.enqueue('assessment', 1);
      const now = Date.now();
      f.store.initializeAssessmentGate('chatgpt', now);
      f.store.transitionAssessmentGate(
        {
          type: 'rate_limit',
          now,
          error: 'Rate limited',
          classification: 'TRANSIENT',
          retryAfterMs: 5000,
        },
        {
          baseMs: 1,
          maxDelayMs: 2000,
          maxFailures: 2,
          maxMs: 10_000,
        },
      );
      let calls = 0;
      const start = () =>
        startAssessmentWorker(
          f.store,
          f.queues,
          async () => ({ cv: 'cv', profile: 'profile' }),
          async () => {
            calls++;
            return assessment;
          },
        );
      let worker = await start();
      try {
        await worker.waitUntilReady();
        await until(() => worker.isRateLimited(), 'worker rate limiter');
        const closing = worker.close();
        const closedPromptly = await Promise.race([
          closing.then(() => true),
          delay(1000).then(() => false),
        ]);
        assert.equal(
          closedPromptly,
          true,
          'worker should stop during cooldown',
        );
        worker = await start();
        await delay(100);
        assert.equal(calls, 0);
        assert.equal(f.store.assessmentGate().state, 'cooling_down');
        await until(() => Boolean(f.store.getAssessment(1)));
        assert.equal(f.store.assessmentGate().state, 'running');
      } finally {
        await worker.close();
      }
    },
  );

  await t.test(
    'crawl delivery processes two listings concurrently and retains the rest',
    async (t) => {
      const f = fixture(t);
      const gate = Promise.withResolvers();
      const firstTwo = Promise.withResolvers();
      f.releases.push(gate.resolve);
      const started = [];
      const worker = await startCrawlWorker(f.store, f.queues, async (url) => {
        started.push(url);
        if (started.length === 2) firstTwo.resolve();
        await gate.promise;
        return { text: 'Job description' };
      });
      try {
        f.store.saveResults([1, 2, 3, 4, 5].map(result));
        await Promise.all(
          [1, 2, 3, 4, 5].map((id) => f.queues.enqueue('crawl', id)),
        );
        assert.equal(await f.queues.queues.crawl.getGlobalConcurrency(), 2);
        await firstTwo.promise;
        assert.equal(started.length, 2);
        gate.resolve();
        await until(() => started.length === 5);
      } finally {
        gate.resolve();
        await worker.waitUntilReady().catch(() => {});
        await worker.close();
      }
    },
  );

  await t.test(
    'google discovery processes five ATS searches concurrently, retains the rest waiting and deduplicates per ATS',
    async (t) => {
      const gate = Promise.withResolvers();
      const firstFive = Promise.withResolvers();
      const started = [];
      const f = fixture(t, async ({ url }) => {
        if (url.hostname !== 'api.autom.dev') return undefined;
        started.push(url.searchParams.get('query'));
        if (started.length === 5) firstFive.resolve();
        await gate.promise;
        return Response.json({ organic_results: [] });
      });
      f.releases.push(gate.resolve);
      await f.start(['google']);
      assert.equal(await f.google.queue.getGlobalConcurrency(), 5);
      await assert.rejects(f.google.enqueue(), /Invalid Google ATS target/);
      const tasks = await Promise.all(
        GOOGLE_ATS.map((ats) => f.google.enqueue(ats)),
      );
      await firstFive.promise;
      assert.equal(started.length, 5);
      const counts = await f.google.queue.getJobCounts('active', 'wait');
      assert.equal(counts.active, 5);
      assert.equal(counts.wait, GOOGLE_ATS.length - 5);
      const duplicateActive = await f.google.enqueue(GOOGLE_ATS[0]);
      const duplicateWaiting = await f.google.enqueue(GOOGLE_ATS.at(-1));
      assert.equal(duplicateActive.id, tasks[0].id);
      assert.equal(duplicateWaiting.id, tasks.at(-1).id);
      assert.deepEqual(
        await f.google.queue.getJobCounts('active', 'wait'),
        counts,
      );
      gate.resolve();
      await f.idle();
      assert.equal(started.length, GOOGLE_ATS.length);
    },
  );

  await t.test(
    'new workers leave retained legacy queue deliveries untouched',
    async (t) => {
      const f = fixture(t);
      const legacy = new Queue('crawl', {
        prefix: `${f.queues.prefix}-legacy`,
        connection: { url: redisUrl },
      });
      t.after(async () => {
        await legacy.obliterate();
        await legacy.close();
      });
      const retained = await legacy.add(
        'crawl',
        { id: 1 },
        { jobId: 'listing-1' },
      );
      f.store.saveResults([result(1)]);
      await f.start();
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.ok(f.store.getAssessment(1));
      assert.equal(await retained.getState(), 'waiting');
      assert.deepEqual((await legacy.getJob('listing-1')).data, { id: 1 });
    },
  );

  await t.test(
    'assessment delivery repair and explicit retry preserve the checkpoint',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Complete description');
      f.store.activateAssessment(1);
      const docs = async () => ({
        cv: 'Private CV',
        profile: 'Private profile',
      });
      let worker = await startAssessmentWorker(
        f.store,
        f.queues,
        docs,
        async () => {
          throw new Error('Model unavailable');
        },
      );
      try {
        await f.queues.repair(f.store, 'assessment');
        await until(
          () =>
            f.store.stages(1).find((stage) => stage.stage === 'assessment')
              .state === 'failed',
        );
      } finally {
        await worker.close();
      }
      const report = {
        company: null,
        role: null,
        summary: 'Build software.',
        schedule_manila: null,
        hard_stops: [],
        eligibility: [],
        requirements: [],
        compensation: { advertised: null, vs_profile: 'not_stated' },
        strengths: [],
        concerns: [],
        confidence: 'medium',
        decision_changing_questions: [],
        score: 4,
        verdict_reason: 'Strong fit.',
        verdict: 'Apply',
      };
      worker = await startAssessmentWorker(
        f.store,
        f.queues,
        docs,
        async () => report,
      );
      try {
        await f.queues.retry(f.store, 'assessment', 1);
        await until(() => f.store.getAssessment(1) !== undefined);
        assert.deepEqual(f.store.getAssessment(1), {
          version: 1,
          assessment: report,
        });
        assert.equal(
          f.store.stages(1).find((stage) => stage.stage === 'assessment')
            .generation,
          1,
        );
        assert.ok(!JSON.stringify(f.output).includes('Private CV'));
      } finally {
        await worker.close();
      }
    },
  );

  await t.test(
    'delivery events distinguish terminal, skipped, retrying and exhausted work',
    async (t) => {
      const f = fixture(t, ({ url }) =>
        url.hostname === 'boards-api.greenhouse.io'
          ? new Response('', { status: 404 })
          : undefined,
      );
      f.store.saveResults([result(1), result(2)]);
      await f.start(['crawl']);
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.ok(f.output.some((event) => event.outcome === 'terminal_crawl'));
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.ok(
        f.output.some(
          (event) =>
            event.outcome === 'skipped' && event.stage_state === 'terminal',
        ),
      );
      await f.stop();
      const worker = await f.queues.startWorker(f.store, 'crawl', async () => {
        throw new Error('fixture delivery failure', {
          cause: new Error('fixture cause'),
        });
      });
      try {
        await f.queues.queues.crawl.add(
          'crawl',
          { id: 2 },
          {
            jobId: 'listing-2',
            attempts: 2,
            backoff: { type: 'fixed', delay: 10 },
          },
        );
        await until(async () =>
          (await f.queues.queues.crawl.getJob('listing-2'))
            ?.getState()
            .then((state) => state === 'failed'),
        );
        const ends = f.output.filter(
          (event) =>
            event.listing_id === 2 && event.event === 'delivery_finished',
        );
        assert.deepEqual(
          ends.map((event) => [
            event.outcome,
            event.attempt,
            event.attempt_limit,
          ]),
          [
            ['retrying', 1, 2],
            ['exhausted', 2, 2],
          ],
        );
        assert.equal(ends[0].stage_state, 'pending');
        assert.equal(ends[1].stage_state, 'failed');
        assert.equal(ends[1].error.cause.message, 'fixture cause');
      } finally {
        await worker.close();
      }
    },
  );

  await t.test(
    'partial discovery dispatches saved results before recording a failed run',
    async (t) => {
      const f = fixture(t, ({ url }) =>
        url.hostname === 'api.autom.dev'
          ? url.searchParams.get('page') === '1'
            ? Response.json({
                organic_results: [{ link: result(1).url, title: 'Engineer' }],
                pagination: { has_next_page: true, next: 2 },
              })
            : new Response('Unavailable', { status: 503 })
          : undefined,
      );
      await f.start(['google', ...stages]);
      const task = await f.google.enqueue('greenhouse');
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
      assert.deepEqual(
        f.store.notifications().map(({ kind, source, target, partial }) => ({
          kind,
          source,
          target,
          partial,
        })),
        [
          {
            kind: 'search_failed',
            source: 'google',
            target: 'greenhouse',
            partial: true,
          },
        ],
      );
      assert.match((await f.google.queue.getJob(task.id)).failedReason, /503/);
      assert.equal(
        f.requests.filter(({ url }) => url.hostname === 'api.autom.dev').length,
        2,
      );
      const end = f.output.find(
        (event) => event.outcome === 'discovery_partial_failure',
      );
      assert.equal(end.added, 1);
      assert.match(end.error.message, /503/);
      assert.equal(end.delivery_outcome, 'exhausted');
      assert.equal(end.delivery_id, task.id);
      assert.equal(end.attempt, 1);
      assert.equal(end.attempt_limit, 1);
      assert.ok(end.elapsed_ms >= 0);
      assert.ok(end.error.stack);
      for (const stage of stages) {
        const events = f.output.filter((event) => event.stage === stage);
        assert.equal(events.length, 2);
        assert.equal(events[0].event, 'delivery_started');
        assert.equal(events[1].outcome, 'checkpoint_saved');
        assert.equal(events[1].listing_id, 1);
        assert.equal(events[0].delivery_id, events[1].delivery_id);
      }
    },
  );

  await t.test(
    'Freehire source crawls before dispatching assessment',
    async (t) => {
      const f = fixture(t, ({ url }) =>
        url.hostname === 'freehire.me'
          ? Response.json({
              data: [
                {
                  url: result(1).url,
                  title: 'Engineer',
                  description: 'Full Freehire Laravel listing',
                },
              ],
              meta: { total: 1, limit: 100, offset: 0 },
            })
          : undefined,
      );
      await f.start(['google', 'freehire', ...stages]);
      const task = await f.freehire.enqueue();
      assert.equal(task.opts.deduplication.id, 'freehire');
      assert.equal(
        (await f.google.enqueue('greenhouse')).opts.deduplication.id,
        'greenhouse',
      );
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
      assert.ok(
        f.store.getJob(1).listing_text.includes('Listing 1: US Laravel role'),
      );
      assert.equal(
        f.requests.filter(
          ({ url }) => url.hostname === 'boards-api.greenhouse.io',
        ).length,
        1,
      );
      for (const queue of [f.google, f.freehire]) {
        assert.equal(queue.queue.jobsOpts.attempts, 1);
      }
      assert.equal(await f.google.queue.getGlobalConcurrency(), 5);
      assert.equal(await f.freehire.queue.getGlobalConcurrency(), 1);
      assert.ok(
        f.output.some(
          (outcome) => outcome.source === 'freehire' && outcome.added === 1,
        ),
      );
    },
  );

  await t.test(
    'Freehire crawl dispatch gap is repairable without resetting failed crawls',
    async (t) => {
      const f = fixture(t, ({ url }) =>
        url.hostname === 'freehire.me'
          ? Response.json({
              data: [1, 2].map((id) => ({
                url: result(id).url,
                title: 'Engineer',
                description: 'Saved Freehire Laravel',
              })),
              meta: { total: 2, limit: 100, offset: 0 },
            })
          : undefined,
      );
      f.store.saveResults([result(2)]);
      f.store.failStage(1, 'crawl', 'Exhausted', true);
      f.queues.queues.crawl.jobsOpts.sizeLimit = 1;
      await f.start(['freehire']);
      const task = await f.freehire.enqueue();
      await f.idle();
      assert.match(
        (await f.freehire.queue.getJob(task.id)).failedReason,
        /size/i,
      );
      const imported = f.store
        .listReviewJobs('active')
        .find((job) => job.url === result(1).url);
      assert.equal(f.store.getJob(imported.id).listing_text, null);
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').state,
        'failed',
      );
      delete f.queues.queues.crawl.jobsOpts.sizeLimit;
      await f.start(stages);
      await f.queues.repair(f.store);
      await f.idle();
      assert.ok(
        f.store.stages(imported.id).every(({ state }) => state === 'complete'),
      );
      assert.equal(
        f.requests.filter(({ url }) => url.hostname === 'freehire.me').length,
        1,
      );
    },
  );

  await t.test(
    'Freehire preserves completed pages and dispatches before a later page failure',
    async (t) => {
      const f = fixture(t, ({ url }) =>
        url.hostname === 'freehire.me'
          ? url.searchParams.get('offset') === '0'
            ? Response.json({
                data: [
                  {
                    url: result(1).url,
                    title: 'Engineer',
                    description: 'Freehire Laravel',
                  },
                ],
                meta: { total: 2, limit: 100, offset: 0 },
              })
            : new Response('', { status: 503 })
          : undefined,
      );
      await f.start(['freehire', ...stages]);
      const task = await f.freehire.enqueue();
      await f.idle();
      assert.match(
        (await f.freehire.queue.getJob(task.id)).failedReason,
        /503/,
      );
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
      assert.equal(f.output[0].source, 'freehire');
    },
  );

  await t.test(
    'manual source commands honor enabled without constructing unrelated dependencies',
    async (t) => {
      const f = fixture(t);
      const dependencies = {
        loadProfile: async () => profile,
        createDiscoveryQueue: async (source) => {
          assert.equal(source, 'freehire');
          return new DiscoveryQueue(source, redisUrl, f.freehire.prefix);
        },
        createStore: async () => assert.fail('database'),
        createLlm: () => assert.fail('model'),
      };
      t.mock.method(console, 'error', () => {});
      assert.equal(await main(['fetch', 'freehire'], dependencies), 1);
      assert.equal(await f.freehire.queue.getWaitingCount(), 0);
      assert.equal(
        await main(['fetch', 'freehire'], {
          ...dependencies,
          loadProfile: async () => ({
            ...profile,
            freehire: { ...profile.freehire, enabled: true },
          }),
        }),
        0,
      );
      assert.equal(await f.freehire.queue.getWaitingCount(), 1);
      assert.equal(f.requests.length, 0);
    },
  );

  await t.test(
    'independent schedules use source defaults and enabled queues only',
    async (t) => {
      const f = fixture(t);
      const before = {
        google: process.env.GOOGLE_CRON,
        freehire: process.env.FREEHIRE_CRON,
      };
      delete process.env.GOOGLE_CRON;
      delete process.env.FREEHIRE_CRON;
      try {
        const running = startDiscoveryScheduler({
          google: f.google,
          freehire: f.freehire,
        });
        assert.deepEqual(
          f.output.filter((event) => event.event === 'scheduler_scheduled'),
          [
            {
              event: 'scheduler_scheduled',
              source: 'google',
              worker: 'google',
              cron: '0 * * * *',
              timezone: 'UTC',
            },
            {
              event: 'scheduler_scheduled',
              source: 'freehire',
              worker: 'freehire',
              cron: '*/15 * * * *',
              timezone: 'UTC',
            },
          ],
        );
        assert.deepEqual(f.output.at(-1), {
          event: 'scheduler_ready',
          source_count: 2,
        });
        process.emit('SIGTERM');
        await running;
        f.output.length = 0;
        const independent = startDiscoveryScheduler({
          google: f.google,
          freehire: f.freehire,
          googleCron: '0 0 1 1 *',
          freehireCron: '* * * * * *',
        });
        try {
          await until(
            async () => (await f.freehire.queue.getWaitingCount()) > 0,
          );
          assert.equal(await f.google.queue.getWaitingCount(), 0);
        } finally {
          process.emit('SIGTERM');
          await independent;
        }
        await assert.rejects(
          startDiscoveryScheduler({
            freehire: f.freehire,
            freehireCron: 'invalid',
          }),
          /FREEHIRE_CRON/,
        );
      } finally {
        if (before.google === undefined) delete process.env.GOOGLE_CRON;
        else process.env.GOOGLE_CRON = before.google;
        if (before.freehire === undefined) delete process.env.FREEHIRE_CRON;
        else process.env.FREEHIRE_CRON = before.freehire;
      }
    },
  );

  await t.test(
    'exhausted assessment delivery, repair and explicit retry preserve the crawl',
    async (t) => {
      let offline = true;
      const f = fixture(t, ({ body }) =>
        body?.text.format.name === 'job_assessment_v1' && offline
          ? new Response('Model unavailable', { status: 503 })
          : undefined,
      );
      f.store.saveResults([result(1)]);
      await f.start();
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'assessment').state,
        'failed',
      );
      assert.match(
        f.store.stages(1).find((s) => s.stage === 'assessment').error,
        /503/,
      );
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').state,
        'complete',
      );
      const saved = f.store.getJob(1);
      const count = f.requests.length;
      const outcome = await reviewJobs(
        f.store,
        async (stage, id) => {
          await f.queues.enqueue(stage, id);
        },
        (id) => f.queues.syncFailures(f.store, id),
        1,
      );
      assert.equal(outcome.reviewed, 0);
      assert.match(outcome.failures[0], /Job 1 assessment:/);
      await f.queues.repair(f.store);
      await f.idle();
      assert.equal(f.requests.length, count);
      offline = false;
      await f.queues.retry(f.store, 'assessment', 1);
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'assessment').generation,
        1,
      );
      assert.equal(f.store.getJob(1).listing_text, saved.listing_text);
      assert.deepEqual(f.store.getAssessment(1).assessment, assessment);
      assert.equal(f.requests.length, count + 1);
    },
  );

  await t.test(
    'a failed-task read captured before reset cannot fail the new retry generation',
    async (t) => {
      const f = fixture(t, () => new Response('', { status: 503 }));
      f.store.saveResults([result(1)]);
      await f.start(['crawl']);
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').state,
        'failed',
      );
      const reading = f.queues.syncFailures(f.store, 1);
      f.store.resetStage(1, 'crawl');
      await reading;
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').state,
        'pending',
      );
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').generation,
        1,
      );
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').error,
        '',
      );
    },
  );

  await t.test(
    'repair restores delivery after retry resets SQLite but enqueue fails',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.failStage(1, 'crawl', 'Previous outage', true);
      f.queues.queues.crawl.jobsOpts.sizeLimit = 1;
      await assert.rejects(f.queues.retry(f.store, 'crawl', 1), /size/i);
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').state,
        'pending',
      );
      assert.equal(
        f.store.stages(1).find((s) => s.stage === 'crawl').generation,
        1,
      );
      delete f.queues.queues.crawl.jobsOpts.sizeLimit;
      await f.start();
      await f.queues.repair(f.store);
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
    },
  );

  await t.test(
    'crawl redelivery repairs assessment handoff without repeating extraction',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Checkpoint Laravel');
      await f.start();
      await f.queues.enqueue('crawl', 1);
      await f.idle();
      assert.equal(f.store.getJob(1).listing_text, 'Checkpoint Laravel');
      assert.deepEqual(f.store.getAssessment(1).assessment, assessment);
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].body.text.format.name, 'job_assessment_v1');
    },
  );

  await t.test(
    'review selects active unfinished listings, respects its limit and repair finishes the remainder',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1), result(2), result(3)]);
      f.store.setReviewStatus('1', 'hidden');
      f.store.saveListingText(2, 'Checkpoint Laravel');
      await f.start();
      assert.deepEqual(
        await reviewJobs(
          f.store,
          async (stage, id) => {
            await f.queues.enqueue(stage, id);
          },
          (id) => f.queues.syncFailures(f.store, id),
          1,
        ),
        {
          reviewed: 1,
          pending: 1,
          failures: [],
        },
      );
      await f.idle();
      assert.equal(f.store.getJob(2).listing_text, 'Checkpoint Laravel');
      assert.equal(f.store.getJob(3).listing_text, null);
      await f.queues.repair(f.store);
      await f.idle();
      assert.equal(f.store.pendingCount(), 0);
      assert.equal(f.store.getJob(1).listing_text, null);
      await assert.rejects(
        reviewJobs(
          f.store,
          async (stage, id) => {
            await f.queues.enqueue(stage, id);
          },
          (id) => f.queues.syncFailures(f.store, id),
          0,
        ),
        /Invalid review limit/,
      );
      f.store.setReviewStatus('1', 'active');
      await f.queues.repair(f.store);
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
    },
  );

  await t.test(
    'cancelling review waiting preserves decisions; hiding work ends waiting',
    async (t) => {
      const f = fixture(t);
      f.store.saveResults([result(1)]);
      f.store.saveListingText(1, 'Checkpoint Laravel');
      const saved = f.store.getJob(1);
      const controller = new AbortController();
      controller.abort(new Error('cancelled'));
      await assert.rejects(
        reviewJobs(
          f.store,
          async (stage, id) => {
            await f.queues.enqueue(stage, id);
          },
          (id) => f.queues.syncFailures(f.store, id),
          1,
          controller.signal,
        ),
        /cancelled/,
      );
      assert.deepEqual(f.store.getJob(1), saved);
      const waiting = reviewJobs(
        f.store,
        async (stage, id) => {
          await f.queues.enqueue(stage, id);
        },
        (id) => f.queues.syncFailures(f.store, id),
        1,
      );
      await until(async () =>
        Boolean(await f.queues.queues.assessment.getJob('listing-1')),
      );
      f.store.setReviewStatus('1', 'hidden');
      assert.deepEqual((await waiting).failures, ['Job 1: no longer active']);
    },
  );

  await t.test(
    'CLI starts all consumers with the shared profile and drains active work',
    async (t) => {
      const gate = Promise.withResolvers();
      let assessmentStarted = false;
      const f = fixture(t, async ({ url, body }) => {
        if (url.hostname === 'api.autom.dev')
          return Response.json({
            organic_results: [1, 2].map((id) => ({
              link: result(id).url,
              title: 'Engineer',
            })),
          });
        if (body?.text.format.name !== 'job_assessment_v1') return;
        assessmentStarted = true;
        await gate.promise;
        return stream(assessment);
      });
      f.releases.push(gate.resolve);
      const observer = new SqliteStore(f.path);
      const signals = ['SIGINT', 'SIGTERM'].map((event) =>
        process.listeners(event),
      );
      let running;
      t.after(async () => {
        gate.resolve();
        if (running) {
          process.emit('SIGTERM');
          await running;
        }
        observer.close();
      });
      let stopped = false;
      running = main(['workers'], {
        loadProfile: async () => profile,
        createLlm: () => f.llm,
        startAssessmentWorker: (store, queues, _load, assess, signal) =>
          startAssessmentWorker(
            store,
            queues,
            async () => ({ cv: 'Candidate CV', profile: 'Candidate profile' }),
            assess,
            signal,
          ),
        createStore: async () => new SqliteStore(f.path),
        createReviewQueues: async () =>
          new ReviewQueues(redisUrl, f.queues.prefix),
        createDiscoveryQueue: async (source) =>
          new DiscoveryQueue(source, redisUrl, f.google.prefix),
      }).then((code) => {
        stopped = true;
        return code;
      });
      f.releases.push(async () => {
        if (running) {
          process.emit('SIGTERM');
          await running;
        }
      });
      await f.google.enqueue('greenhouse');
      await until(() => assessmentStarted);
      await until(() => f.queues.stale.getJobScheduler('daily-stale-check'));
      await until(() => observer.getJob(2)?.listing_text != null);
      await until(
        () =>
          observer
            .heartbeats()
            .some(
              (heartbeat) =>
                heartbeat.role === 'workers' &&
                heartbeat.ready &&
                heartbeat.redisReady,
            ),
        'workers heartbeat',
      );
      process.emit('SIGTERM');
      await delay(30);
      assert.equal(stopped, false);
      gate.resolve();
      assert.equal(await running, 0);
      running = undefined;
      assert.deepEqual(observer.getAssessment(1).assessment, assessment);
      const request = f.requests.find(
        ({ body }) => body?.text.format.name === 'job_assessment_v1',
      ).body;
      assert.deepEqual(JSON.parse(request.input[0].content[0].text), {
        job_description: observer.getJob(1).listing_text,
        cv: 'Candidate CV',
        profile: 'Candidate profile',
      });
      assert.deepEqual(
        ['SIGINT', 'SIGTERM'].map((event) => process.listeners(event)),
        signals,
      );
    },
  );

  for (const failing of ['google', 'freehire', 'assessment']) {
    await t.test(`CLI cleans up when ${failing} cannot start`, async (t) => {
      const f = fixture(t);
      const queues = new ReviewQueues(redisUrl, f.queues.prefix);
      const discovery = ['google', 'freehire'].map(
        (source) => new DiscoveryQueue(source, redisUrl, f.google.prefix),
      );
      const unavailable =
        failing === 'assessment'
          ? queues.queues.assessment
          : discovery.find((queue) => queue.source === failing).queue;
      await unavailable.waitUntilReady();
      await unavailable.close();
      const errors = [];
      t.mock.method(console, 'error', (message) =>
        errors.push(String(message)),
      );
      assert.equal(
        await main(['workers'], {
          loadProfile: async () => ({
            ...profile,
            freehire: { ...profile.freehire, enabled: true },
          }),
          createLlm: () => f.llm,
          createStore: async () => new SqliteStore(f.path),
          createReviewQueues: async () => queues,
          createDiscoveryQueue: async (source) =>
            discovery.find((queue) => queue.source === source),
        }),
        1,
      );
      assert.ok(errors.some((message) => /closed/i.test(message)));
      for (const queue of [f.google, f.freehire])
        assert.deepEqual(await queue.queue.getWorkers(), []);
      await Promise.all(discovery.map((queue) => queue.close()));
      assert.deepEqual(await f.queues.queues.crawl.getWorkers(), []);
    });
  }

  await t.test(
    'Workable discovery dispatches public API extraction and assessment',
    async (t) => {
      const url = 'https://apply.workable.com/example/j/AB1234CDEF';
      const f = fixture(t, ({ url: endpoint }) => {
        if (endpoint.hostname === 'api.autom.dev') {
          assert.match(
            endpoint.searchParams.get('query'),
            /site:apply\.workable\.com/,
          );
          return Response.json({
            organic_results: [{ link: url, title: 'Engineer' }],
          });
        }
        if (endpoint.hostname === 'apply.workable.com') {
          assert.equal(
            endpoint.pathname,
            '/api/v2/accounts/example/jobs/AB1234CDEF',
          );
          return Response.json({
            shortcode: 'AB1234CDEF',
            description: '<p>US Laravel role</p>',
            published: '2026-10-20T00:00:00Z',
          });
        }
      });
      await f.start(['google', ...stages]);
      await f.google.enqueue('workable');
      await until(() => Boolean(f.store.getAssessment(1)));
      await f.idle();
      assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
      assert.equal(f.store.getJob(1).url, url);
      assert.equal(f.store.getJob(1).posted_at, '2026-10-20T00:00:00.000Z');
      assert.match(f.store.getJob(1).listing_text, /US Laravel role/);
      assert.deepEqual(f.store.getAssessment(1).assessment, assessment);
      assert.equal(f.requests.length, 3);
    },
  );

  await t.test(
    'CLI fetch google only enqueues without loading store or model',
    async (t) => {
      const f = fixture(t);
      assert.equal(
        await main(['fetch', 'google'], {
          createDiscoveryQueue: async (source) =>
            new DiscoveryQueue(source, redisUrl, f.google.prefix),
          loadProfile: async () => profile,
          createStore: async () =>
            new SqliteStore(join(root, 'missing-directory', 'jobs.sqlite')),
          createLlm: () => createLlm('unsupported'),
        }),
        0,
      );
      assert.equal(f.requests.length, 0);
      assert.equal(f.output.length, GOOGLE_ATS.length);
      assert.ok(
        f.output.every((line) => line.source === 'google' && line.queued),
      );
      assert.equal(await f.google.queue.getWaitingCount(), GOOGLE_ATS.length);
      f.output.length = 0;
      await f.start(['google']);
      await f.idle();
      const ends = f.output.filter(
        (event) => event.event === 'delivery_finished',
      );
      assert.equal(ends.length, GOOGLE_ATS.length);
      assert.deepEqual(
        ends.map((event) => event.ats).sort(),
        [...GOOGLE_ATS].sort(),
      );
      for (const end of ends) {
        assert.equal(end.source, 'google');
        assert.equal(end.outcome, 'discovery_complete');
        assert.equal(end.added, 0);
        assert.equal(end.pending, 0);
        assert.equal(end.failure_count, 0);
      }
    },
  );

  await t.test(
    'CLI selects each ATS and attempts every sibling after enqueue failure',
    async (t) => {
      const f = fixture(t);
      const dependencies = {
        loadProfile: async () => profile,
        createDiscoveryQueue: async (source) =>
          new DiscoveryQueue(source, redisUrl, f.google.prefix),
        createStore: async () => assert.fail('database'),
        createLlm: () => assert.fail('model'),
      };
      for (const ats of GOOGLE_ATS) {
        assert.equal(
          await main(['fetch', 'google', '--ats', ats], dependencies),
          0,
        );
        assert.equal(f.google.queue.name, 'google');
        const waiting = await f.google.queue.getWaiting();
        assert.equal(waiting.length, 1);
        assert.equal(waiting[0].name, ats);
        assert.deepEqual(waiting[0].data, { ats });
        assert.equal(waiting[0].opts.deduplication.id, ats);
        await f.google.queue.drain();
      }
      const errors = [];
      t.mock.method(console, 'error', (message) => errors.push(message));
      assert.equal(
        await main(['fetch', 'google'], {
          ...dependencies,
          createDiscoveryQueue: async (source) => {
            const queue = await dependencies.createDiscoveryQueue(source);
            const enqueue = queue.enqueue.bind(queue);
            queue.enqueue = async (ats) => {
              if (ats === 'ashby') throw new Error('fixture unavailable');
              return enqueue(ats);
            };
            return queue;
          },
        }),
        1,
      );
      const waiting = await f.google.queue.getWaiting();
      assert.deepEqual(
        waiting.map((job) => job.data.ats).sort(),
        GOOGLE_ATS.filter((ats) => ats !== 'ashby').sort(),
      );
      assert.match(errors[0], /ashby enqueue failed.*fixture unavailable/);
    },
  );

  await t.test(
    'a held ATS search cannot suppress sibling discovery and dispatch',
    async (t) => {
      const gate = Promise.withResolvers();
      let ashbyStarted = false;
      const f = fixture(t, async ({ url }) => {
        if (url.hostname !== 'api.autom.dev') return undefined;
        if (url.searchParams.get('query').includes('site:jobs.ashbyhq.com')) {
          ashbyStarted = true;
          await gate.promise;
          return new Response('Unavailable', { status: 503 });
        }
        return Response.json({
          organic_results: [{ link: result(1).url, title: 'Engineer' }],
        });
      });
      f.releases.push(gate.resolve);
      await f.start(stages);
      const worker = await startGoogleWorker(
        f.store,
        f.queues,
        f.google,
        profile,
      );
      try {
        assert.equal(worker.name, 'google');
        assert.equal(worker.opts.name, 'google');
        assert.equal(worker.opts.concurrency, 5);
        const tasks = await Promise.all(
          GOOGLE_ATS.map((ats) => f.google.enqueue(ats)),
        );
        const ashbyTask = tasks[GOOGLE_ATS.indexOf('ashby')];
        await until(() => ashbyStarted && Boolean(f.store.getAssessment(1)));
        await until(
          () =>
            f.output.filter(
              (event) =>
                event.source === 'google' &&
                event.outcome === 'discovery_complete',
            ).length ===
            GOOGLE_ATS.length - 1,
        );
        assert.equal(await ashbyTask.getState(), 'active');
        assert.ok(f.store.stages(1).every(({ state }) => state === 'complete'));
        gate.resolve();
        await until(async () => (await ashbyTask.getState()) === 'failed');
        const failed = f.output.find(
          (event) =>
            event.worker === 'ashby' && event.event === 'delivery_finished',
        );
        assert.equal(failed.source, 'google');
        assert.equal(failed.ats, 'ashby');
        assert.equal(failed.delivery_outcome, 'exhausted');
        assert.equal(failed.attempt_limit, 1);
      } finally {
        gate.resolve();
        await worker.waitUntilReady().catch(() => {});
        await worker.close();
      }
    },
  );

  await t.test(
    'one Google tick submits sibling queues despite a failed enqueue',
    async (t) => {
      const f = fixture(t);
      const enqueue = f.google.enqueue.bind(f.google);
      t.mock.method(f.google, 'enqueue', async (ats) => {
        if (ats === 'ashby') throw new Error('ashby enqueue failed');
        return enqueue(ats);
      });
      const scheduled = startDiscoveryScheduler({
        google: f.google,
        freehire: f.freehire,
        googleCron: '* * * * * *',
        freehireCron: '* * * * * *',
      });
      try {
        await until(
          async () =>
            (await f.google.queue.getWaitingCount()) ===
              GOOGLE_ATS.length - 1 &&
            (await f.freehire.queue.getWaitingCount()) === 1 &&
            f.output.some(
              (event) => event.worker === 'ashby' && event.outcome === 'failed',
            ),
        );
        assert.equal(f.requests.length, 0);
      } finally {
        process.emit('SIGTERM');
        await scheduled;
      }
    },
  );

  await t.test(
    'CLI scheduler reads enablement without loading database or model',
    async (t) => {
      const f = fixture(t);
      const previous = process.env.GOOGLE_CRON;
      process.env.GOOGLE_CRON = '* * * * * *';
      t.after(() => {
        if (previous === undefined) delete process.env.GOOGLE_CRON;
        else process.env.GOOGLE_CRON = previous;
      });
      const running = main(['scheduler'], {
        createDiscoveryQueue: async (source) =>
          new DiscoveryQueue(source, redisUrl, f.google.prefix),
        loadProfile: async () => profile,
        createStore: async () =>
          new SqliteStore(join(root, 'missing-directory', 'jobs.sqlite')),
        createLlm: () => createLlm('unsupported'),
      });
      try {
        await until(
          async () =>
            (await f.google.queue.getWaitingCount()) === GOOGLE_ATS.length,
          'CLI cron delivery',
        );
      } finally {
        process.emit('SIGTERM');
        assert.equal(await running, 0);
      }
      assert.equal(f.requests.length, 0);
      f.output.length = 0;
      await f.start(['google']);
      await f.idle();
      const finished = f.output.filter(
        (event) => event.event === 'delivery_finished',
      );
      assert.equal(finished.length, GOOGLE_ATS.length);
      for (const event of finished) {
        assert.equal(event.outcome, 'discovery_complete');
        assert.equal(event.added, 0);
        assert.equal(event.pending, 0);
        assert.equal(event.failure_count, 0);
      }
    },
  );

  await t.test(
    'scheduler reports readiness independently of its cron ticks',
    async (t) => {
      const f = fixture(t);
      const running = main(['scheduler'], {
        createDiscoveryQueue: async (source) =>
          new DiscoveryQueue(source, redisUrl, f.google.prefix),
        loadProfile: async () => profile,
        createStore: async () => new SqliteStore(f.path),
      });
      try {
        await until(
          () =>
            f.store
              .heartbeats()
              .some(
                (heartbeat) =>
                  heartbeat.role === 'scheduler' &&
                  heartbeat.ready &&
                  heartbeat.redisReady,
              ),
          'scheduler heartbeat',
        );
      } finally {
        process.emit('SIGTERM');
        assert.equal(await running, 0);
      }
    },
  );

  await t.test(
    'scheduler records failed submissions without stopping',
    async (t) => {
      const f = fixture(t);
      const previous = process.env.GOOGLE_CRON;
      process.env.GOOGLE_CRON = '* * * * * *';
      t.after(() => {
        if (previous === undefined) delete process.env.GOOGLE_CRON;
        else process.env.GOOGLE_CRON = previous;
      });
      const running = main(['scheduler'], {
        createDiscoveryQueue: async (source) => {
          const queue = new DiscoveryQueue(source, redisUrl, f.google.prefix);
          const enqueue = queue.enqueue.bind(queue);
          queue.enqueue = async (ats) => {
            if (ats === 'greenhouse')
              throw new Error('greenhouse enqueue failed');
            return enqueue(ats);
          };
          return queue;
        },
        loadProfile: async () => profile,
        createStore: async () => new SqliteStore(f.path),
      });
      try {
        await until(
          () =>
            f.store
              .notifications()
              .some(
                (item) =>
                  item.kind === 'scheduler_enqueue_failed' &&
                  item.target === 'greenhouse',
              ),
          'scheduler failure notification',
        );
        assert.ok(f.output.some((event) => event.event === 'scheduler_ready'));
      } finally {
        process.emit('SIGTERM');
        assert.equal(await running, 0);
      }
    },
  );

  await t.test(
    'scheduler validates cron and delivers discovery only after a tick',
    async (t) => {
      const f = fixture(t);
      await assert.rejects(
        startDiscoveryScheduler({ google: f.google, googleCron: 'invalid' }),
        /GOOGLE_CRON/,
      );
      const scheduled = startDiscoveryScheduler({
        google: f.google,
        googleCron: '* * * * * *',
      });
      try {
        assert.equal(await f.google.queue.getWaitingCount(), 0);
        await until(
          async () =>
            (await f.google.queue.getWaitingCount()) === GOOGLE_ATS.length &&
            f.output.filter(
              (event) => event.event === 'scheduler_enqueue_finished',
            ).length === GOOGLE_ATS.length,
          'cron tick',
        );
      } finally {
        process.emit('SIGTERM');
        await scheduled;
      }
      const submissions = f.output.filter(
        (event) => event.event === 'scheduler_enqueue_finished',
      );
      assert.equal(submissions.length, GOOGLE_ATS.length);
      const submission = submissions[0];
      assert.equal(submission.source, 'google');
      assert.equal(submission.outcome, 'submitted');
      assert.equal(typeof submission.delivery_id, 'string');
      assert.ok(submission.elapsed_ms >= 0);
      assert.ok(
        f.output.some(
          (event) =>
            event.event === 'scheduler_enqueue_started' &&
            event.scheduled_at === submission.scheduled_at,
        ),
      );
      assert.deepEqual(f.output.slice(-2), [
        { event: 'scheduler_draining', active_enqueues: 0 },
        { event: 'scheduler_stopped' },
      ]);
      f.output.length = 0;
      await f.start(['google']);
      await f.idle();
      const finished = f.output.filter(
        (event) => event.event === 'delivery_finished',
      );
      assert.equal(finished.length, GOOGLE_ATS.length);
      for (const event of finished) {
        assert.equal(event.outcome, 'discovery_complete');
        assert.equal(event.added, 0);
        assert.equal(event.pending, 0);
        assert.equal(event.failure_count, 0);
      }
    },
  );

  await t.test(
    'scheduler reports overlap and drains an in-flight submission before stopping',
    async (t) => {
      const f = fixture(t);
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      const enqueue = f.google.enqueue.bind(f.google);
      t.mock.method(f.google, 'enqueue', async (ats) => {
        await held;
        return enqueue(ats);
      });
      const scheduled = startDiscoveryScheduler({
        google: f.google,
        googleCron: '* * * * * *',
      });
      try {
        await until(
          () =>
            f.output.some((event) => event.event === 'scheduler_tick_skipped'),
          'overlapping tick',
        );
        assert.equal(
          f.output.filter(
            (event) => event.event === 'scheduler_enqueue_started',
          ).length,
          GOOGLE_ATS.length,
        );
        const skipped = f.output.find(
          (event) => event.event === 'scheduler_tick_skipped',
        );
        assert.equal(skipped.source, 'google');
        assert.equal(skipped.worker, 'google');
        assert.equal(skipped.reason, 'enqueue_in_progress');
        process.emit('SIGTERM');
        await until(
          () => f.output.some((event) => event.event === 'scheduler_draining'),
          'scheduler draining',
        );
        assert.equal(
          f.output.find((event) => event.event === 'scheduler_draining')
            .active_enqueues,
          GOOGLE_ATS.length,
        );
        assert.ok(
          !f.output.some((event) => event.event === 'scheduler_stopped'),
        );
      } finally {
        process.emit('SIGTERM');
        release();
        await scheduled;
      }
      assert.equal(f.output.at(-2).outcome, 'submitted');
      assert.equal(f.output.at(-1).event, 'scheduler_stopped');
      assert.equal(await f.google.queue.getWaitingCount(), GOOGLE_ATS.length);
    },
  );

  await t.test(
    'scheduler continues after enqueue failures and stops cleanly',
    async (t) => {
      const f = fixture(t);
      f.google.queue.jobsOpts.sizeLimit = 1;
      const scheduled = startDiscoveryScheduler({
        google: f.google,
        googleCron: '* * * * * *',
      });
      try {
        await until(
          () =>
            f.output.filter(
              (event) =>
                event.event === 'scheduler_enqueue_finished' &&
                event.outcome === 'failed',
            ).length >=
            GOOGLE_ATS.length * 2,
          'next tick after enqueue failure',
        );
      } finally {
        process.emit('SIGTERM');
        await scheduled;
      }
      assert.equal(f.requests.length, 0);
      const failures = f.output.filter((event) => event.outcome === 'failed');
      assert.ok(
        failures.every(
          (event) =>
            event.source === 'google' &&
            event.recovery === 'next_scheduled_tick' &&
            event.elapsed_ms >= 0 &&
            event.error.stack,
        ),
      );
      assert.equal(f.output.at(-1).event, 'scheduler_stopped');
    },
  );

  await t.test(
    'worker blocking connection reset restores ready status and closes cleanly',
    async (t) => {
      const f = fixture(t);
      const worker = await startCrawlWorker(f.store, f.queues);
      const backend = worker.getBackend();
      const blockingClient = await backend.blockingClient;
      try {
        assert.equal(blockingClient.status, 'ready');
        await backend.disconnectBlocking(true);
        assert.equal(blockingClient.status, 'end');
        await backend.reconnectBlocking();
        assert.equal(blockingClient.status, 'ready');
        await worker.close();
        assert.equal(blockingClient.raw.isOpen, false);
      } finally {
        await worker.close();
      }
    },
  );
});
