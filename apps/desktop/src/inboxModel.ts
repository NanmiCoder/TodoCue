import type { InboxBatchInput, InboxPatch, InboxReminder, Task } from "@todocue/shared";
import { reschedule, type RescheduleMode } from "./dates.js";

export type InboxMode = "reminders" | "batch" | "inbox";
export type InboxFilter = "all" | "unplanned" | InboxReminder["kind"];
export interface InboxRow {
  task: Task;
  reminder?: InboxReminder;
}

export function unplanned(task: Task): boolean {
  return task.status === "todo" && !task.scheduledDate && !task.scheduledAt;
}

export function inInbox(task: Task): boolean {
  return unplanned(task) && !task.dueDate && !task.dueAt && !task.reminderAt;
}

export function inboxRows(mode: InboxMode, tasks: Task[], reminders: InboxReminder[], search: string): InboxRow[] {
  const query = search.trim().toLowerCase();
  const open = tasks.filter(task => task.status === "todo" && (!query ||
    [task.title, task.project, task.notes].some(text => text?.toLowerCase().includes(query))));
  if (mode === "batch") return open.map(task => ({ task }));
  if (mode === "inbox") return open.filter(inInbox).map(task => ({ task }));
  const byId = new Map(open.map(task => [task.id, task]));
  const result: InboxRow[] = [];
  for (const reminder of reminders) {
    const task = byId.get(reminder.taskId);
    if (!task || task.reminderAt !== reminder.fireAt || reminder.status === "cancelled") continue;
    result.push({ task, reminder });
    byId.delete(task.id);
  }
  return result;
}

export function filterInbox(rows: InboxRow[], filter: InboxFilter): InboxRow[] {
  if (filter === "all") return rows;
  return rows.filter(({ task, reminder }) => filter === "unplanned" ? unplanned(task) : reminder?.kind === filter);
}

export function staleSelection(selected: InboxRow[], current: InboxRow[]): boolean {
  if (!selected.length) return false;
  const rows = new Map(current.map(row => [row.task.id, row]));
  return selected.some(({ task, reminder }) => {
    const row = rows.get(task.id);
    return row?.task.version !== task.version || row.reminder?.id !== reminder?.id || row.reminder?.kind !== reminder?.kind;
  });
}

export function batchTarget(task: Task) {
  return { id: task.id, expectedVersion: task.version };
}

export function batchUpdate(tasks: Task[], patch: InboxPatch): InboxBatchInput {
  return { action: "update", items: tasks.map(task => ({ ...batchTarget(task), patch })) };
}

export function batchReschedule(tasks: Task[], date: string, mode: RescheduleMode, now = Date.now()): InboxBatchInput {
  const items = tasks.map(task => {
    const { expectedVersion, timezone, ...patch } = reschedule(task, date, mode, now);
    return { ...batchTarget(task), patch };
  });
  return { action: "update", items };
}

export const clearPlan: InboxPatch = { scheduledAt: null, scheduledDate: null };
export const moveToInbox: InboxPatch = { ...clearPlan, dueAt: null, dueDate: null, reminderAt: null };
