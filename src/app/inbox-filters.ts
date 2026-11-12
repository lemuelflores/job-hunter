import type { Assessment } from '../core/assessment.ts';
import { REVIEW_STATUSES, type ReviewStatus } from '../core/listing.ts';

export interface InboxFilters {
  query: string;
  status: ReviewStatus;
  verdicts: Assessment['verdict'][];
  minScore: string;
}

export const recommendations = ['Apply', 'Maybe', 'Skip'] as const;
export const validScore = (value: string) =>
  /^(?:[0-4](?:\.\d)?|5(?:\.0)?)$/.test(value) && Number(value) > 0;

export interface FilterableListing {
  company: string;
  title: string;
  reviewStatus: ReviewStatus;
  processing: string;
  assessment: Pick<Assessment, 'verdict' | 'score'> | null;
}

export function readFilters(
  params: URLSearchParams,
  defaultStatus: ReviewStatus,
): InboxFilters {
  const status = params.get('status');
  const score = params.get('minScore') ?? '';
  return {
    query: params.get('q') ?? '',
    status: REVIEW_STATUSES.find((value) => value === status) ?? defaultStatus,
    verdicts: recommendations.filter((value) =>
      params.getAll('recommendation').includes(value),
    ),
    minScore: validScore(score) ? score : '',
  };
}

export function matchesInboxFilters(
  item: FilterableListing,
  { query, status, verdicts, minScore }: InboxFilters,
): boolean {
  const term = query.trim().toLocaleLowerCase();
  return (
    item.reviewStatus === status &&
    (!verdicts.length ||
      Boolean(item.assessment && verdicts.includes(item.assessment.verdict))) &&
    (!validScore(minScore) ||
      Boolean(item.assessment && item.assessment.score >= Number(minScore))) &&
    [
      item.company,
      item.title,
      item.processing,
      item.assessment?.verdict ?? '',
    ].some((value) => value.toLocaleLowerCase().includes(term))
  );
}
