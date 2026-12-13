import { z } from "zod";
import { Reminder, SnoozeInput, UpdateTaskInput } from "./schemas.js";

export const INBOX_BATCH_LIMIT = 200;

export const InboxReminder = Reminder.extend({
  kind: z.enum(["missed", "submitted", "snoozed", "failed", "retrying", "pending"]),
});
export type InboxReminder = z.infer<typeof InboxReminder>;
export type DesktopReminderRef = Pick<Reminder, "id" | "taskId" | "fireAt">;

export const InboxPatch = UpdateTaskInput.pick({
  scheduledDate: true,
  scheduledAt: true,
  dueDate: true,
  dueAt: true,
  reminderAt: true,
  project: true,
  priority: true,
}).refine(patch => Object.values(patch).some(value => value !== undefined), "empty patch");
export type InboxPatch = z.infer<typeof InboxPatch>;

const target = z.object({ id: z.string().min(1), expectedVersion: z.number().int().positive() }).strict();
const targets = z.array(target).min(1).max(INBOX_BATCH_LIMIT);

export const InboxBatchInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("complete"), items: targets }).strict(),
  z.object({
    action: z.literal("snooze"),
    items: targets,
    minutes: SnoozeInput.shape.minutes,
    until: SnoozeInput.shape.until.unwrap().pipe(z.iso.datetime({ offset: true })).optional(),
  }).strict().refine(input => (input.minutes === undefined) !== (input.until === undefined), "choose minutes or until"),
  z.object({
    action: z.literal("update"),
    items: z.array(target.extend({ patch: InboxPatch })).min(1).max(INBOX_BATCH_LIMIT),
  }).strict(),
]).refine(input => new Set(input.items.map(item => item.id)).size === input.items.length, "duplicate task");
export type InboxBatchInput = z.infer<typeof InboxBatchInput>;

export const InboxUndoInput = z.object({ token: z.string().uuid() }).strict();
export type InboxUndoInput = z.infer<typeof InboxUndoInput>;

export interface InboxBatchResult {
  count: number;
  undoToken: string;
}

export interface InboxUndoResult {
  count: number;
  expiredReminders: number;
}
