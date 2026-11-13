import { REVIEW_STATUSES, type ReviewStatus } from '../core/listing.ts';
import type { StageState } from '../core/stages.ts';
import type { SqliteStore } from '../infra/sqlite.ts';
import { matchesInboxFilters, readFilters } from './inbox-filters.ts';
import type { ReviewListing } from './review-inbox.tsx';

export interface InboxCursor {
  epoch: string;
  revision: number;
}

interface StoredReviewJob {
  id: number;
  company: string;
  location: string;
  title: string;
  url: string;
  source: string;
  posted_at: string | null;
  first_seen: string | null;
  status: ReviewStatus;
  stages: StageState[];
}

function processingState(
  assessment: ReviewListing['assessment'],
  failed: boolean,
  unavailable: boolean,
  notScheduled: boolean,
): ReviewListing['processing'] {
  if (assessment) return 'complete';
  if (failed) return 'failed';
  if (unavailable) return 'unavailable';
  if (notScheduled) return 'not_scheduled';
  return 'waiting';
}

function toReviewListing(
  store: SqliteStore,
  job: StoredReviewJob,
): ReviewListing {
  const crawl = job.stages.find((stage) => stage.stage === 'crawl');
  const stage = job.stages.find((stage) => stage.stage === 'assessment');
  const failed = [crawl, stage].find((item) => item?.state === 'failed');
  let assessment = null;
  let invalid = false;
  try {
    assessment = store.getAssessment(job.id)?.assessment ?? null;
  } catch {
    invalid = true;
  }
  const processing = processingState(
    assessment,
    Boolean(failed),
    invalid || crawl?.state === 'terminal',
    !stage,
  );
  return {
    id: job.id,
    revision: store.listingRevision(job.id),
    company: job.company,
    location: job.location,
    title: job.title,
    url: job.url,
    source: job.source,
    postedAt: job.posted_at,
    foundAt: job.first_seen,
    reviewStatus: job.status,
    processing,
    assessment,
    error: invalid
      ? 'The saved assessment is unavailable.'
      : failed?.error || (crawl?.state === 'terminal' ? crawl.error : null),
  };
}

export function getReviewListing(
  store: SqliteStore,
  id: number,
): ReviewListing | undefined {
  return store.readSnapshot(() => {
    const job = store.reviewJob(id);
    if (!job) return undefined;
    return toReviewListing(store, job);
  });
}

export function listInbox(
  store: SqliteStore,
  statuses: readonly ReviewStatus[] = REVIEW_STATUSES,
): ReviewListing[] {
  return store.readSnapshot(() =>
    statuses.flatMap((status) =>
      store.listReviewJobs(status).map((job) => toReviewListing(store, job)),
    ),
  );
}

export function filteredInbox(
  store: SqliteStore,
  params: URLSearchParams,
  selectedId: number | null = null,
) {
  return store.readSnapshot(() => {
    const state = store.inboxState();
    const selectedJob =
      selectedId === null ? undefined : store.reviewJob(selectedId);
    const defaultStatus = selectedJob?.status ?? 'active';
    const filters = readFilters(params, defaultStatus);
    const all = listInbox(store, [filters.status]);
    const listings = all.filter((item) => matchesInboxFilters(item, filters));
    if (
      selectedJob &&
      selectedJob.status !== filters.status &&
      !listings.some((item) => item.id === selectedJob.id)
    ) {
      const selectedListing = toReviewListing(store, selectedJob);
      if (
        matchesInboxFilters(selectedListing, {
          ...filters,
          status: selectedListing.reviewStatus,
        })
      ) {
        listings.push(selectedListing);
        listings.sort((a, b) => b.id - a.id);
      }
    }
    return {
      listings,
      total: all.length,
      cursor: { epoch: state.epoch, revision: state.revision },
    };
  });
}
