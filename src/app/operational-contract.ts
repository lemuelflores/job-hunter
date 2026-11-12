import * as v from 'valibot';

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
});
export type Health = v.InferOutput<typeof healthSchema>;
