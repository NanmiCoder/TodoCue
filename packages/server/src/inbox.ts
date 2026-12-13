import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { assertDate, parseInstant, reminderFromRow, type ReminderRow, type TaskEngine } from "@todocue/engine";
import {
  API_PREFIX, InboxBatchInput, InboxUndoInput, TodoCueError,
  type InboxBatchResult, type InboxPatch, type InboxReminder, type InboxUndoResult, type Task,
} from "@todocue/shared";

const undoKey = "inbox.lastBatch";

interface UndoItem {
  id: string;
  expectedVersion: number;
  patch: InboxPatch;
  snoozed: boolean;
}

interface UndoRecord {
  token: string;
  reopen: boolean;
  items: UndoItem[];
}

function currentReminders(engine: TaskEngine): InboxReminder[] {
  const rows = engine.db.prepare(`
    SELECT reminders.* FROM tasks JOIN reminders
      ON reminders.task_id = tasks.id AND reminders.fire_at = tasks.reminder_at
    WHERE tasks.status = 'todo' AND reminders.status != 'cancelled'
      AND (reminders.status != 'pending' OR reminders.fire_at <= ? OR reminders.channel = 'snoozed')
    ORDER BY reminders.fire_at, reminders.updated_at DESC, reminders.rowid DESC
  `).iterate(engine.nowIso()) as Iterable<ReminderRow>;
  const seen = new Set<string>();
  const reminders: InboxReminder[] = [];
  for (const row of rows) {
    if (row.status === "cancelled" || seen.has(row.task_id)) continue;
    seen.add(row.task_id);
    const kind = row.status !== "pending" ? row.status
      : row.last_error ? "retrying" : row.channel === "snoozed" ? "snoozed" : "pending";
    reminders.push({ ...reminderFromRow(row), kind });
  }
  return reminders;
}

function inverse(before: Task, after: Task): InboxPatch {
  const patch: InboxPatch = {};
  if (before.project !== after.project) patch.project = before.project;
  if (before.priority !== after.priority) patch.priority = before.priority;
  if (before.scheduledAt !== after.scheduledAt || before.scheduledDate !== after.scheduledDate) {
    patch.scheduledDate = before.scheduledDate;
    patch.scheduledAt = before.scheduledAt;
  }
  if (before.dueAt !== after.dueAt || before.dueDate !== after.dueDate) {
    patch.dueDate = before.dueDate;
    patch.dueAt = before.dueAt;
  }
  if (before.reminderAt !== after.reminderAt) patch.reminderAt = before.reminderAt;
  return patch;
}

function applyBatch(engine: TaskEngine, input: InboxBatchInput): InboxBatchResult {
  return engine.tx(() => {
    const pendingFor = engine.db.prepare("SELECT channel FROM reminders WHERE task_id = ? AND status = 'pending'");
    const until = input.action !== "snooze" ? null : input.until
      ? parseInstant(input.until, "UTC", "until")
      : new Date(engine.now().getTime() + input.minutes! * 60_000).toISOString();
    if (until && until <= engine.nowIso()) throw TodoCueError.validation("The snooze time must be in the future");
    const items: UndoItem[] = [];
    for (const item of input.items) {
      const { id, expectedVersion } = item;
      const before = engine.getTask(id);
      if (before.version !== expectedVersion) throw TodoCueError.conflict(id, expectedVersion, before.version);
      if (before.status !== "todo") throw TodoCueError.invalidState("Only open tasks can be changed", { id });
      const previous = before.reminderAt ? pendingFor.get(id) as { channel: string | null } | undefined : undefined;
      let after: Task;
      if ("patch" in item) {
        const { patch } = item;
        if (patch.scheduledDate) assertDate(patch.scheduledDate, "scheduledDate");
        if (patch.dueDate) assertDate(patch.dueDate, "dueDate");
        if (patch.reminderAt && parseInstant(patch.reminderAt, before.timezone, "reminderAt") <= engine.nowIso()) {
          throw TodoCueError.validation("The new reminder must be in the future", { id });
        }
        if (Object.entries(patch).every(([field, value]) => before[field as keyof InboxPatch] === value)) continue;
        after = engine.updateTask(id, { ...patch, expectedVersion });
      } else if (until) {
        if (!before.reminderAt) throw TodoCueError.invalidState("No reminder to snooze", { id });
        if (before.reminderAt === until) continue;
        after = engine.snoozeTask(id, { until, expectedVersion });
      } else {
        after = engine.completeTask(id, { expectedVersion });
      }
      items.push({
        id, expectedVersion: after.version, patch: inverse(before, after),
        snoozed: previous?.channel === "snoozed",
      });
    }
    if (!items.length) throw TodoCueError.invalidState("No changes");
    const record: UndoRecord = { token: randomUUID(), reopen: input.action === "complete", items };
    engine.setSetting(undoKey, JSON.stringify(record));
    return { count: items.length, undoToken: record.token };
  });
}

function undoBatch(engine: TaskEngine, { token }: InboxUndoInput): InboxUndoResult {
  return engine.tx(() => {
    const saved = engine.getSetting(undoKey);
    const record = saved ? JSON.parse(saved) as UndoRecord : null;
    if (!record || record.token !== token) throw TodoCueError.invalidState("No matching batch to undo");
    const handled = engine.db.prepare(`SELECT 1 FROM reminders WHERE task_id = ? AND fire_at = ?
      AND status IN ('submitted', 'missed', 'failed') LIMIT 1`);
    let expiredReminders = 0;
    for (const { id, expectedVersion, patch, snoozed } of record.items) {
      const task = engine.getTask(id);
      if (task.version !== expectedVersion) throw TodoCueError.conflict(id, expectedVersion, task.version);
      const original = record.reopen ? task.reminderAt : patch.reminderAt;
      if (original && original <= engine.nowIso() && !handled.get(id, original)) {
        patch.reminderAt = null;
        expiredReminders++;
      }
      const current = record.reopen ? engine.reopenTask(id, { expectedVersion }) : task;
      if (Object.keys(patch).length) engine.updateTask(id, { ...patch, expectedVersion: current.version });
      if (snoozed && original && original > engine.nowIso()) {
        engine.db.prepare("UPDATE reminders SET channel = 'snoozed' WHERE task_id = ? AND status = 'pending'").run(id);
      }
    }
    engine.db.prepare("DELETE FROM settings WHERE key = ?").run(undoKey);
    return { count: record.items.length, expiredReminders };
  });
}

export function registerInbox(app: FastifyInstance, { engine }: { engine: TaskEngine }): void {
  const path = `${API_PREFIX}/inbox`;
  app.get(path, async () => ({ reminders: currentReminders(engine) }));
  app.post(`${path}/batch`, async request => applyBatch(engine, InboxBatchInput.parse(request.body)));
  app.post(`${path}/undo`, async request => undoBatch(engine, InboxUndoInput.parse(request.body)));
}
