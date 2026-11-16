import type { AssessmentGatePolicy } from '../core/assessment-gate.ts';
import type { SqliteStore } from '../infra/sqlite.ts';
import type {
  AssessmentReviewer,
  CandidateDocuments,
} from '../integrations/llm/types.ts';

export interface AssessmentRequestHooks {
  onBeforeRequest(): Promise<{
    probeToken: string | null;
    now(): number;
    policy: AssessmentGatePolicy;
  }>;
}

export async function assessJob(
  store: SqliteStore,
  id: number,
  loadDocuments: () => Promise<CandidateDocuments>,
  review: AssessmentReviewer,
  signal?: AbortSignal,
  hooks?: AssessmentRequestHooks,
): Promise<void> {
  signal?.throwIfAborted();
  if (!store.needsStage(id, 'assessment')) return;
  const job = store.getJob(id);
  if (job?.status !== 'active' || job.listing_text === null) return;
  const generation = store
    .stages(id)
    .find((stage) => stage.stage === 'assessment')?.generation;
  if (generation === undefined) return;
  const documents = await loadDocuments();
  signal?.throwIfAborted();
  const slot = await hooks?.onBeforeRequest();
  const assessment = await review({
    listingText: job.listing_text,
    ...documents,
    signal,
  });
  signal?.throwIfAborted();
  store.saveAssessment(
    id,
    assessment,
    generation,
    slot?.probeToken
      ? { token: slot.probeToken, now: slot.now(), policy: slot.policy }
      : undefined,
  );
}
