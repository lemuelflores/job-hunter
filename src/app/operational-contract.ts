import * as v from 'valibot';
import { AssessmentSchema } from '../core/assessment.ts';
import { REVIEW_STATUSES } from '../core/listing.ts';

export const cursorSchema = v.object({
  epoch: v.pipe(v.string(), v.minLength(1)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type InboxCursor = v.InferOutput<typeof cursorSchema>;

export const statusTotalsSchema = v.object({
  active: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  applied: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  hidden: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  rejected: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  stale: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export type StatusTotals = v.InferOutput<typeof statusTotalsSchema>;

export const listingSchema = v.object({
  id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  company: v.string(),
  location: v.string(),
  title: v.string(),
  url: v.string(),
  source: v.string(),
  postedAt: v.nullable(v.string()),
  foundAt: v.nullable(v.string()),
  reviewStatus: v.picklist(REVIEW_STATUSES),
  processing: v.picklist([
    'waiting',
    'complete',
    'failed',
    'unavailable',
    'not_scheduled',
  ]),
  assessment: v.nullable(AssessmentSchema),
  error: v.nullable(v.string()),
});

export const notificationSchema = v.object({
  id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  kind: v.picklist(['search_failed', 'scheduler_enqueue_failed']),
  source: v.picklist(['google', 'freehire']),
  target: v.string(),
  partial: v.boolean(),
  createdAt: v.string(),
  read: v.boolean(),
});
export type Notification = v.InferOutput<typeof notificationSchema>;

const healthState = v.picklist(['unknown', 'ready', 'unavailable', 'disabled']);
export const healthSchema = v.object({
  workers: healthState,
  scheduler: healthState,
  redis: healthState,
  automPaymentRequired: v.optional(v.boolean()),
  assessment: v.optional(
    v.nullable(
      v.object({
        state: v.picklist(['running', 'cooling_down', 'paused']),
        provider: v.picklist(['chatgpt', 'gemini', 'groq']),
        reason: v.nullable(v.string()),
        resetAt: v.nullable(v.string()),
        resumeState: v.picklist(['idle', 'waiting_for_job', 'probing']),
      }),
    ),
  ),
});
export type Health = v.InferOutput<typeof healthSchema>;

export const inboxSchema = v.object({
  cursor: v.optional(cursorSchema),
  listings: v.array(listingSchema),
  total: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  notifications: v.array(notificationSchema),
  health: healthSchema,
});
export type InboxSnapshot = v.InferOutput<typeof inboxSchema>;

export const streamMessageSchema = v.variant('type', [
  v.object({
    type: v.literal('ready'),
    cursor: cursorSchema,
    totals: statusTotalsSchema,
    notifications: v.array(notificationSchema),
    health: healthSchema,
  }),
  v.object({
    type: v.literal('reset'),
    cursor: cursorSchema,
    totals: statusTotalsSchema,
    notifications: v.array(notificationSchema),
    health: healthSchema,
  }),
  v.object({
    type: v.literal('listing'),
    cursor: cursorSchema,
    listing: listingSchema,
    totals: statusTotalsSchema,
  }),
  v.object({
    type: v.literal('notifications'),
    cursor: cursorSchema,
    notifications: v.array(notificationSchema),
  }),
  v.object({
    type: v.literal('health'),
    health: healthSchema,
  }),
]);
export type StreamMessage = v.InferOutput<typeof streamMessageSchema>;

export function formatCursor(cursor: InboxCursor): string {
  return `${cursor.epoch}:${cursor.revision}`;
}

export function parseCursor(
  raw: string | null | undefined,
): InboxCursor | null {
  if (!raw) return null;
  const separator = raw.lastIndexOf(':');
  if (separator <= 0) return null;
  const epoch = raw.slice(0, separator);
  const revisionText = raw.slice(separator + 1);
  if (!/^[1-9]\d*$/.test(revisionText)) return null;
  const revision = Number(revisionText);
  const parsed = v.safeParse(cursorSchema, { epoch, revision });
  return parsed.success ? parsed.output : null;
}
