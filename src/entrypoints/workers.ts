import type { DiscoveryQueue, ReviewQueues } from '../infra/bullmq.ts';
import type { Profile } from '../infra/config.ts';
import type { SqliteStore } from '../infra/sqlite.ts';
import type { ListingExtractor } from '../integrations/extraction.ts';
import type {
  AssessmentReviewer,
  CandidateDocuments,
} from '../integrations/llm/types.ts';
import type { FreehireConfig } from '../integrations/search/freehire.ts';
import { assessJob } from '../workflow/assess-job.ts';
import { crawlJob } from '../workflow/crawl.ts';
import {
  type DiscoveryResult,
  discoverFreehireJobs,
  discoverGoogleJobs,
} from '../workflow/discover.ts';
import {
  createCrawlExtractors,
  createFreehireSearch,
  createGoogleSearch,
  type GoogleAts,
} from './compose.ts';
import { reportDiscovery } from './operational-report.ts';

function startDiscoveryWorker(
  queue: DiscoveryQueue,
  discover: (ats: GoogleAts) => Promise<DiscoveryResult>,
) {
  return queue.startWorker(async (ats) => {
    const outcome = await discover(ats);
    return {
      added: outcome.added,
      pending: outcome.pending,
      failure_count: outcome.failures.length,
    };
  });
}

export function startGoogleWorker(
  store: SqliteStore,
  queues: ReviewQueues,
  queue: DiscoveryQueue,
  profile: Profile,
) {
  return startDiscoveryWorker(queue, (ats) =>
    reportDiscovery(
      store,
      'google',
      ats,
      createGoogleSearch(profile.google, ats, store),
      (search) =>
        discoverGoogleJobs(
          store,
          search,
          async (stage, id) => {
            await queues.enqueue(stage, id);
          },
          (id) => queues.syncFailures(store, id),
        ),
    ),
  );
}

export function startFreehireWorker(
  store: SqliteStore,
  queues: ReviewQueues,
  queue: DiscoveryQueue,
  config: FreehireConfig,
) {
  return startDiscoveryWorker(queue, () =>
    reportDiscovery(
      store,
      'freehire',
      'freehire',
      createFreehireSearch(config),
      (search) =>
        discoverFreehireJobs(
          store,
          search,
          async (stage, id) => {
            await queues.enqueue(stage, id);
          },
          (id) => queues.syncFailures(store, id),
        ),
    ),
  );
}

export function startCrawlWorker(
  store: SqliteStore,
  queues: ReviewQueues,
  scrape?: ListingExtractor,
  signal?: AbortSignal,
) {
  const extractors = scrape
    ? { ats: [], fallback: scrape }
    : createCrawlExtractors();
  return queues.startWorker(
    store,
    'crawl',
    (id) =>
      crawlJob(
        store,
        id,
        extractors,
        async (stage, id) => {
          await queues.enqueue(stage, id);
        },
        signal,
      ),
    signal,
  );
}

export function startAssessmentWorker(
  store: SqliteStore,
  queues: ReviewQueues,
  loadDocuments: () => Promise<CandidateDocuments>,
  assess: AssessmentReviewer,
  signal?: AbortSignal,
) {
  return queues.startWorker(
    store,
    'assessment',
    (id, hooks, requestSignal) =>
      assessJob(
        store,
        id,
        loadDocuments,
        assess,
        requestSignal ?? signal,
        hooks,
      ),
    signal,
  );
}
