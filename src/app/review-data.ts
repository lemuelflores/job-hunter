import { REVIEW_STATUSES, type ReviewStatus } from '../core/listing.ts';
import type { SqliteStore } from '../infra/sqlite.ts';
import { readFilters, validScore } from './inbox-filters.ts';
import type { ReviewListing } from './review-inbox.tsx';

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

export function listInbox(
  store: SqliteStore,
  statuses: readonly ReviewStatus[] = REVIEW_STATUSES,
): ReviewListing[] {
  return statuses.flatMap((status) =>
    store.listReviewJobs(status).map((job) => {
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
        company: job.company,
        location: job.location,
        title: job.title,
        url: job.url,
        source: job.source,
        postedAt: job.posted_at,
        foundAt: job.first_seen,
        reviewStatus: status,
        processing,
        assessment,
        error: invalid
          ? 'The saved assessment is unavailable.'
          : failed?.error || (crawl?.state === 'terminal' ? crawl.error : null),
      };
    }),
  );
}

export function filteredInbox(
  store: SqliteStore,
  params: URLSearchParams,
  selectedId: number | null = null,
) {
  const defaultStatus =
    selectedId === null
      ? 'active'
      : (store.getJob(selectedId)?.status ?? 'active');
  const filters = readFilters(params, defaultStatus);
  const all = listInbox(store, [filters.status]);
  const term = filters.query.trim().toLocaleLowerCase();
  const listings = all.filter(
    (item) =>
      (!filters.verdicts.length ||
        (item.assessment &&
          filters.verdicts.includes(item.assessment.verdict))) &&
      (!validScore(filters.minScore) ||
        (item.assessment &&
          item.assessment.score >= Number(filters.minScore))) &&
      [
        item.company,
        item.title,
        item.processing,
        item.assessment?.verdict ?? '',
      ].some((value) => value.toLocaleLowerCase().includes(term)),
  );
  return { listings, total: all.length };
}
