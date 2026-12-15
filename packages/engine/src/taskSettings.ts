import { TodoCueError } from "@todocue/shared";
import { parseChecklistRow } from "./checklists.js";
import type { SqliteDatabase } from "./db.js";
import { RESET_REMINDER_DELIVERY } from "./rows.js";

/** Schema version that moved per-task metadata out of `settings` into `task_checklists` / `task_stats`. */
export const TASK_METADATA_SCHEMA = 7;

const invalid = () => TodoCueError.validation("Invalid task metadata in backup");

function checkChecklist(row: { task_id: string; version: number; items: string; subtask_ids: string }): void {
  try {
    parseChecklistRow(row, row.task_id);
  } catch {
    throw invalid();
  }
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Checks the per-task metadata tables after rows were copied from a backup of schema 7 or later. */
function validateTables(db: SqliteDatabase): void {
  for (const prefix of ["", "trash_"]) {
    for (const row of db.prepare(`SELECT * FROM ${prefix}task_checklists`).iterate() as Iterable<Parameters<typeof checkChecklist>[0]>) {
      checkChecklist(row);
    }
    for (const row of db.prepare(`SELECT * FROM ${prefix}task_stats`).iterate() as Iterable<{ focus_spent_ms: unknown; planner_deferrals: unknown }>) {
      if (!count(row.focus_spent_ms) || !count(row.planner_deferrals)) throw invalid();
    }
  }
}

/** Converts the pre-7 `settings` keys of a backup into the metadata tables, keeping only rows whose task was restored. */
function convertLegacyKeys(source: SqliteDatabase, db: SqliteDatabase): void {
  const read = source.prepare("SELECT key, value FROM settings WHERE key GLOB ?");
  for (const [prefix, key] of [["", ""], ["trash_", "trash."]] as const) {
    const exists = db.prepare(`SELECT 1 FROM ${prefix}tasks WHERE id = ?`);
    const checklist = `${key}checklists.task.`;
    const insertChecklist = db.prepare(`INSERT INTO ${prefix}task_checklists (task_id, version, items, subtask_ids) VALUES (?, ?, ?, ?)`);
    for (const { key: name, value } of read.iterate(`${checklist}*`) as Iterable<{ key: string; value: unknown }>) {
      const taskId = name.slice(checklist.length);
      if (!exists.get(taskId)) continue;
      let list: { version?: unknown; items?: unknown; subtaskIds?: unknown };
      try {
        list = JSON.parse(String(value));
      } catch {
        throw invalid();
      }
      if (!list || typeof list !== "object" || Object.keys(list).length !== 3) throw invalid();
      const row = { task_id: taskId, version: list.version as number, items: JSON.stringify(list.items), subtask_ids: JSON.stringify(list.subtaskIds) };
      checkChecklist(row);
      insertChecklist.run(row.task_id, row.version, row.items, row.subtask_ids);
    }
    const stats = new Map<string, { focus: number; deferrals: number }>();
    for (const [field, start] of [["focus", `${key}focus.spent:`], ["deferrals", `${key}planner.deferrals.`]] as const) {
      for (const { key: name, value } of read.iterate(`${start}*`) as Iterable<{ key: string; value: unknown }>) {
        const taskId = name.slice(start.length);
        if (!exists.get(taskId)) continue;
        if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid();
        const entry = stats.get(taskId) ?? { focus: 0, deferrals: 0 };
        entry[field] = Number(value);
        stats.set(taskId, entry);
      }
    }
    const insertStats = db.prepare(`INSERT INTO ${prefix}task_stats (task_id, focus_spent_ms, planner_deferrals) VALUES (?, ?, ?)`);
    for (const [taskId, { focus, deferrals }] of stats) insertStats.run(taskId, focus, deferrals);
  }
}

/**
 * Brings per-task metadata in line with a restored backup. Tables of a schema 7+ backup were already
 * copied with the other tables and are only validated here; older backups are converted from `settings`.
 * Transient runtime state, including the reminder delivery columns, never comes back from a backup.
 */
export function restoreTaskSettings(source: SqliteDatabase, db: SqliteDatabase, schema: number): void {
  if (schema >= TASK_METADATA_SCHEMA) validateTables(db);
  else convertLegacyKeys(source, db);
  db.exec("DELETE FROM settings WHERE key IN ('focus.session', 'inbox.lastBatch')");
  // The scheduler's delivery state (previews, quiet-hours deferrals, follow-ups) starts over.
  for (const table of ["reminders", "trash_reminders"]) db.exec(`UPDATE ${table} SET ${RESET_REMINDER_DELIVERY}`);
}
