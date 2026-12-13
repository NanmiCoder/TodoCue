import { ChecklistItem, MAX_CHECKLIST_ITEMS, MAX_SUBTASKS, TodoCueError } from "@todocue/shared";
import type { SqliteDatabase } from "./db.js";

const checklist = "checklists.task.";
const prefixes = [checklist, "focus.spent:", "planner.deferrals."];

export function moveTaskSettings(db: SqliteDatabase, id: string, action: "archive" | "restore" | "purge"): void {
  const move = db.prepare(action === "purge" ? "DELETE FROM settings WHERE key = ?" : "UPDATE settings SET key = ? WHERE key = ?");
  for (const prefix of prefixes) {
    const active = prefix + id;
    const archived = "trash." + active;
    if (action === "purge") move.run(archived);
    else if (action === "archive") move.run(archived, active);
    else move.run(active, archived);
  }
}

function validChecklist(value: string, taskId: string): boolean {
  const list = JSON.parse(value);
  if (!list || Object.keys(list).length !== 3 || !Number.isSafeInteger(list.version) || list.version < 0
    || !Array.isArray(list.items) || list.items.length > MAX_CHECKLIST_ITEMS
    || !Array.isArray(list.subtaskIds) || list.subtaskIds.length > MAX_SUBTASKS) return false;
  const items = ChecklistItem.array().parse(list.items);
  return new Set(items.map((item) => item.id)).size === items.length
    && new Set(list.subtaskIds).size === list.subtaskIds.length
    && list.subtaskIds.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 100 && id !== taskId);
}

export function restoreTaskSettings(source: SqliteDatabase, db: SqliteDatabase): void {
  const read = source.prepare("SELECT key, value FROM settings WHERE key GLOB ?");
  const clear = db.prepare("DELETE FROM settings WHERE key GLOB ?");
  const insert = db.prepare("INSERT INTO settings(key,value) VALUES (?,?)");
  for (const archived of [false, true]) {
    const exists = db.prepare(`SELECT 1 FROM ${archived ? "trash_tasks" : "tasks"} WHERE id = ?`);
    for (const prefix of prefixes) {
      const start = (archived ? "trash." : "") + prefix;
      clear.run(start + "*");
      for (const { key, value } of read.iterate(start + "*") as Iterable<{ key: string; value: string }>) {
        const taskId = key.slice(start.length);
        if (!exists.get(taskId)) continue;
        if (typeof value !== "string" || (prefix === checklist ? !validChecklist(value, taskId)
          : !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
          throw TodoCueError.validation("Invalid task metadata in backup");
        }
        insert.run(start + taskId, value);
      }
    }
  }
  db.exec("DELETE FROM settings WHERE key IN ('focus.session', 'inbox.lastBatch', 'reminder.delivery')");
}
