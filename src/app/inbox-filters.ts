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
