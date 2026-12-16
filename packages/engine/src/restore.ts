import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import {
  AttachmentUpload, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENT_BYTES, OrderingState, PeriodicOccurrence,
  PeriodicReminder, Reminder, Series, Task, TodoCueError, WorkflowContext, isTodoCueError, normalizePeriodicConfig,
} from "@todocue/shared";
import { CURRENT_SCHEMA_VERSION, type SqliteDatabase } from "./db.js";
import type { TaskEngine } from "./engine.js";
import { nextPeriodicAt } from "./periodic.js";
import { restoreTaskSettings } from "./taskSettings.js";
import {
  REMINDER_DELIVERY_DEFAULTS, REMINDER_DELIVERY_SCHEMA, reminderFromRow, seriesFromRow, taskFromRow, type ReminderRow, type SeriesRow,
  type TaskRow,
} from "./rows.js";
import { assertDate, assertTimezone, localDateOf } from "./time.js";

const tables = {
  series: 1, tasks: 1, reminders: 1, attachments: 2, periodic_reminders: 4, periodic_occurrences: 4,
  trash_tasks: 5, trash_reminders: 5, trash_attachments: 5, task_workflows: 5, trash_workflows: 5,
  task_checklists: 7, task_stats: 7, trash_task_checklists: 7, trash_task_stats: 7,
  task_origins: 9, trash_task_origins: 9,
};

function check(condition: unknown): asserts condition {
  if (!condition) throw TodoCueError.validation("The selected backup is incomplete or damaged");
}

function checkSource(source: SqliteDatabase) {
  const entries = source.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").pluck().all();
  check(entries.includes("schema_migrations") && entries.includes("settings"));
  const versions = source.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all();
  if (!versions.length || versions.length > CURRENT_SCHEMA_VERSION || versions.some((version, index) => version !== index + 1)) {
    throw TodoCueError.validation("Unsupported backup schema version");
  }
  for (const [name, since] of Object.entries({ ...tables, list_ordering: 3 })) {
    if (name === "task_workflows" && versions.length < 5) continue;
    check(entries.includes(name) === (versions.length >= since));
  }
  check(source.pragma("integrity_check", { simple: true }) === "ok" && !source.prepare("PRAGMA foreign_key_check").get());
  return { schema: versions.length, entries };
}

function copyRows(source: SqliteDatabase, db: SqliteDatabase, table: string, version: number): void {
  const columns = (db.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name);
  const select = columns.map((column) => {
    if (column === "wait_data" || (column === "cue_emitted_at" && version < 2)) return "NULL";
    // Reminder delivery columns arrived in v8; older backups get their initial values.
    if (version < REMINDER_DELIVERY_SCHEMA && Object.hasOwn(REMINDER_DELIVERY_DEFAULTS, column)) return REMINDER_DELIVERY_DEFAULTS[column]!;
    return column;
  });
  const rows = source.prepare(`SELECT ${select.join(",")} FROM ${table} ORDER BY rowid`).raw().iterate() as Iterable<unknown[]>;
  const insert = db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`);
  for (const row of rows) insert.run(...row);
}

function validateTimes(...instants: (string | null)[]): void {
  check(instants.every((instant) => instant === null || (typeof instant === "string" && Number.isFinite(Date.parse(instant)))));
}

function validateTasks(db: SqliteDatabase, prefix: "" | "trash_"): void {
  for (const row of db.prepare(`SELECT * FROM ${prefix}tasks`).iterate() as Iterable<TaskRow & { deleted_at: string }>) {
    Task.parse(taskFromRow(row));
    assertTimezone(row.timezone);
    check(row.version >= 1 && (row.series_id === null) === (row.occurrence_date === null));
    if (row.scheduled_date) assertDate(row.scheduled_date, "scheduledDate");
    if (row.due_date) assertDate(row.due_date, "dueDate");
    if (row.occurrence_date) assertDate(row.occurrence_date, "occurrenceDate");
    validateTimes(row.scheduled_at, row.due_at, row.reminder_at, row.completed_at, row.created_at, row.updated_at);
    if (prefix) check(typeof row.deleted_at === "string" && Number.isFinite(Date.parse(row.deleted_at)));
  }
  check(!db.prepare(`SELECT task_id FROM ${prefix}reminders WHERE status = 'pending' GROUP BY task_id HAVING count(*) > 1`).get());
  for (const row of db.prepare(`SELECT * FROM ${prefix}reminders`).iterate() as Iterable<ReminderRow>) {
    Reminder.parse(reminderFromRow(row));
    validateTimes(row.fire_at, row.next_attempt_at, row.submitted_at, row.created_at, row.updated_at);
  }
  check(!db.prepare(`SELECT task_id FROM ${prefix}attachments GROUP BY task_id HAVING count(*) > ? OR sum(size) > ?`).get(
    MAX_ATTACHMENTS, MAX_TASK_ATTACHMENT_BYTES,
  ));
  const files = db.prepare(`SELECT id, name, media_type, size, sha256, content, created_at FROM ${prefix}attachments`).iterate() as
    Iterable<{ id: string; name: string; media_type: string; size: number; sha256: string; content: Buffer; created_at: string }>;
  for (const file of files) {
    check(typeof file.id === "string" && !!file.id && typeof file.created_at === "string");
    validateTimes(file.created_at);
    AttachmentUpload.shape.name.parse(file.name);
    AttachmentUpload.shape.mediaType.parse(file.media_type);
    check(Buffer.isBuffer(file.content) && file.size <= MAX_ATTACHMENT_BYTES && file.size === file.content.length
      && createHash("sha256").update(file.content).digest("hex") === file.sha256);
  }
}

function versionFloor(db: SqliteDatabase): number {
  const floor = db.prepare(`SELECT max(value) FROM (
    SELECT max(version) AS value FROM tasks UNION ALL SELECT max(version) FROM trash_tasks
    UNION ALL SELECT max(version) FROM series UNION ALL SELECT revision FROM list_ordering
    UNION ALL SELECT max(version) FROM task_workflows UNION ALL SELECT max(version) FROM trash_workflows
    UNION ALL SELECT max(json_extract(data, '$.version')) FROM periodic_reminders
    UNION ALL SELECT max(json_extract(data, '$.revision')) FROM periodic_reminders
  )`).pluck().get() as number;
  check(Number.isSafeInteger(floor) && floor >= 0 && floor < Number.MAX_SAFE_INTEGER - 1);
  return floor;
}

function resetPeriodic(engine: TaskEngine, version: number): void {
  const { db } = engine;
  const rules = db.prepare("SELECT id, data FROM periodic_reminders").all() as { id: string; data: string }[];
  const update = db.prepare("UPDATE periodic_reminders SET data = ? WHERE id = ?");
  const now = engine.now();
  for (const { id, data } of rules) {
    const rule = PeriodicReminder.omit({ state: true, summary: true, currentOccurrence: true }).parse(JSON.parse(data));
    check(rule.id === id);
    assertTimezone(rule.timezone);
    const { title, intervalMinutes, weekdays, windows, mode, followUpMinutes, enabled, timezone } = rule;
    normalizePeriodicConfig({ title, intervalMinutes, weekdays, windows, mode, followUpMinutes, enabled, timezone }, timezone);
    rule.currentOccurrenceId = null;
    rule.stateDate = localDateOf(now, timezone);
    rule.nextFireAt = enabled && rule.pausedOn !== rule.stateDate ? nextPeriodicAt(rule, now) : null;
    rule.version = rule.revision = version;
    rule.updatedAt = now.toISOString();
    update.run(JSON.stringify(rule), id);
  }
  const occurrences = db.prepare("SELECT id, rule_id, data FROM periodic_occurrences").iterate() as
    Iterable<{ id: string; rule_id: string; data: string }>;
  for (const row of occurrences) {
    const occurrence = PeriodicOccurrence.parse(JSON.parse(row.data));
    check(occurrence.id === row.id && occurrence.ruleId === row.rule_id);
  }
  db.exec(`UPDATE periodic_occurrences SET data = json_set(data, '$.result', 'cancelled', '$.delivery', 'cancelled', '$.claimToken', NULL)
    WHERE json_extract(data, '$.result') = 'pending'`);
}

export function restoreSnapshot(engine: TaskEngine, file: string, verifyUnchanged: () => void): void {
  const { db } = engine;
  let source: SqliteDatabase | undefined;
  try {
    source = new Database(file, { readonly: true, fileMustExist: true });
    source.pragma("trusted_schema = OFF");
    source.exec("BEGIN");
    const { schema, entries } = checkSource(source);
    const snapshot = source;
    const ordering = schema < 3 ? { revision: 0, groups: "[]" } : snapshot.prepare(
      "SELECT revision, groups FROM list_ordering WHERE singleton = 1",
    ).get() as { revision: number; groups: string };
    OrderingState.parse({ revision: ordering.revision, groups: JSON.parse(ordering.groups) });
    engine.tx(() => {
      db.exec("UPDATE list_ordering SET undo = NULL WHERE 0");
      verifyUnchanged();
      const floor = versionFloor(db);
      for (const name of Object.keys(tables).reverse()) db.exec(`DELETE FROM ${name}`);
      for (const name of Object.keys(tables)) {
        if (entries.includes(name)) copyRows(snapshot, db, name, schema);
      }
      check(!db.prepare(`SELECT id FROM trash_tasks WHERE id IN (SELECT id FROM tasks)
        UNION ALL SELECT series_id FROM trash_tasks WHERE series_id IS NOT NULL AND series_id NOT IN (SELECT id FROM series)
        UNION ALL SELECT id FROM trash_reminders WHERE id IN (SELECT id FROM reminders) OR task_id NOT IN (SELECT id FROM trash_tasks)
        UNION ALL SELECT id FROM trash_attachments WHERE id IN (SELECT id FROM attachments)
          OR task_id IS NULL OR task_id NOT IN (SELECT id FROM trash_tasks)`).get());
      validateTasks(db, "");
      validateTasks(db, "trash_");
      restoreTaskSettings(snapshot, db, schema);
      for (const row of db.prepare("SELECT * FROM series").iterate() as Iterable<SeriesRow>) {
        Series.parse(seriesFromRow(row));
        assertTimezone(row.timezone);
        check(row.version >= 1 && (row.rule_kind === "daily" || row.rule_kind === "weekly"));
        assertDate(row.start_date, "startDate");
        if (row.end_date) assertDate(row.end_date, "endDate");
        if (row.generated_through) assertDate(row.generated_through, "generatedThrough");
        validateTimes(row.stopped_at, row.created_at, row.updated_at);
      }
      const version = Math.max(floor, versionFloor(db), ordering.revision) + 1;
      check(Number.isSafeInteger(version));
      const now = engine.nowIso();
      for (const table of ["task_workflows", "trash_workflows"]) {
        const contexts = db.prepare(`SELECT context FROM ${table}`).pluck().iterate() as Iterable<string>;
        for (const context of contexts) WorkflowContext.parse(JSON.parse(context));
        db.prepare(`UPDATE ${table} SET version = ?`).run(version);
      }
      db.prepare("UPDATE series SET version = ?").run(version);
      db.prepare("UPDATE trash_tasks SET version = ?").run(version);
      db.prepare(`UPDATE tasks SET version = ?, reminder_at = CASE WHEN status != 'todo' OR reminder_at > ? THEN reminder_at END`).run(version, now);
      db.prepare(`UPDATE reminders SET status = 'cancelled', updated_at = ? WHERE status = 'pending' AND NOT EXISTS (
        SELECT 1 FROM tasks WHERE tasks.id = reminders.task_id AND status = 'todo' AND reminder_at = reminders.fire_at
      )`).run(now);
      resetPeriodic(engine, version);
      db.prepare("UPDATE list_ordering SET groups = ?, revision = ?, undo = NULL").run(ordering.groups, version);
      db.exec("DELETE FROM idempotency");
      db.exec("DELETE FROM toast_actions");
      engine.ensureSeriesInstances();
      engine.emit("day.changed", engine.today());
      engine.emit("focus.updated");
      engine.emit("reminder.updated");
      engine.emit("periodic.updated");
    });
  } catch (error) {
    if (isTodoCueError(error)) throw error;
    throw TodoCueError.validation("Could not restore the selected backup. Check the file and available disk space.");
  } finally {
    source?.close();
  }
}
