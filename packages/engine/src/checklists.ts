import { createHash, randomUUID } from "node:crypto";
import {
  ChecklistItem, ChecklistTemplates, ErrorCodes, MAX_CHECKLIST_ITEMS, MAX_CHECKLIST_TEMPLATES, MAX_SUBTASKS,
  TodoCueError, isTodoCueError,
  type ApplyChecklist, type ChangeChecklist, type ChangeChecklistTemplate, type ChecklistSnapshot, type Task,
} from "@todocue/shared";
import type { SqliteDatabase } from "./db.js";
import type { TaskEngine } from "./engine.js";

const TEMPLATES_KEY = "checklists.templates";

export interface StoredChecklist {
  version: number;
  items: ChecklistItem[];
  subtaskIds: string[];
}

interface ChecklistRow {
  version: number;
  items: string;
  subtask_ids: string;
}

const invalid = () => new TodoCueError(ErrorCodes.INTERNAL, "Stored checklist data is invalid; no changes were made");

/** Parses and checks one `task_checklists` row; throws on anything a client must never see. */
export function parseChecklistRow(row: ChecklistRow, taskId: string): StoredChecklist {
  let items: ChecklistItem[], subtaskIds: unknown;
  try {
    items = ChecklistItem.array().max(MAX_CHECKLIST_ITEMS).parse(JSON.parse(row.items));
    subtaskIds = JSON.parse(row.subtask_ids);
  } catch {
    throw invalid();
  }
  if (!Number.isSafeInteger(row.version) || row.version < 0 || !Array.isArray(subtaskIds) || subtaskIds.length > MAX_SUBTASKS
    || !subtaskIds.every((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 100)) throw invalid();
  if (subtaskIds.includes(taskId) || new Set(subtaskIds).size !== subtaskIds.length
    || new Set(items.map((item) => item.id)).size !== items.length) {
    throw new TodoCueError(ErrorCodes.INTERNAL, "Invalid checklist references");
  }
  return { version: row.version, items, subtaskIds };
}

function verifyVersion(id: string, expected: number, current: number) {
  if (current !== expected) throw TodoCueError.conflict(id, expected, current);
}

/** Checklists and subtasks of a task, plus the saved template catalog. Callers wrap mutations in `engine.tx`. */
export class ChecklistStore {
  private readonly db: SqliteDatabase;

  constructor(private readonly engine: TaskEngine) {
    this.db = engine.db;
  }

  templates(): ChecklistTemplates {
    const stored = this.engine.getSetting(TEMPLATES_KEY);
    if (stored === null) return { version: 0, templates: [] };
    try {
      return ChecklistTemplates.parse(JSON.parse(stored));
    } catch {
      throw invalid();
    }
  }

  changeTemplate(input: ChangeChecklistTemplate): ChecklistTemplates {
    const catalog = this.templates();
    verifyVersion(TEMPLATES_KEY, input.expectedVersion, catalog.version);
    const index = catalog.templates.findIndex((template) => template.id === input.id);
    if (input.id && index === -1) throw TodoCueError.notFound("checklist template", input.id);
    if (input.action === "delete") {
      catalog.templates.splice(index, 1);
    } else {
      const template = { ...input.template, id: input.id ?? randomUUID() };
      if (index !== -1) catalog.templates[index] = template;
      else if (catalog.templates.length < MAX_CHECKLIST_TEMPLATES) catalog.templates.push(template);
      else throw TodoCueError.validation("Too many saved checklist templates");
    }
    catalog.version++;
    this.engine.setSetting(TEMPLATES_KEY, JSON.stringify(catalog));
    this.engine.emit("task.updated", null, { checklistTemplatesVersion: String(catalog.version) });
    return catalog;
  }

  private read(parent: Task): StoredChecklist {
    const row = this.engine.statement("SELECT version, items, subtask_ids FROM task_checklists WHERE task_id = ?")
      .get(parent.id) as ChecklistRow | undefined;
    return row ? parseChecklistRow(row, parent.id) : { version: 0, items: [], subtaskIds: [] };
  }

  private editable(taskId: string, target: { expectedVersion: number; expectedTaskVersion: number }) {
    const task = this.engine.getTask(taskId);
    verifyVersion(task.id, target.expectedTaskVersion, task.version);
    if (task.status !== "todo") throw TodoCueError.invalidState("Reopen this task before editing its checklist");
    const list = this.read(task);
    verifyVersion(`checklists.task.${task.id}`, target.expectedVersion, list.version);
    return { task, list };
  }

  private snapshotOf(task: Task, list: StoredChecklist): ChecklistSnapshot {
    const subtasks: Task[] = [];
    const unavailableSubtaskIds: string[] = [];
    for (const id of list.subtaskIds) {
      try {
        subtasks.push(this.engine.getTask(id));
      } catch (error) {
        if (!isTodoCueError(error) || error.code !== ErrorCodes.NOT_FOUND) throw error;
        unavailableSubtaskIds.push(id);
      }
    }
    const total = list.items.length + subtasks.filter((child) => child.status === "todo" || child.status === "done").length;
    const done = list.items.filter((item) => item.checked).length + subtasks.filter((child) => child.status === "done").length;
    return { task, version: list.version, items: list.items, subtasks, unavailableSubtaskIds, progress: { done, total } };
  }

  snapshot(taskId: string): ChecklistSnapshot {
    const task = this.engine.getTask(taskId);
    return this.snapshotOf(task, this.read(task));
  }

  private save(task: Task, list: StoredChecklist): ChecklistSnapshot {
    list.version++;
    this.engine.statement(`INSERT INTO task_checklists (task_id, version, items, subtask_ids) VALUES (?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET version = excluded.version, items = excluded.items, subtask_ids = excluded.subtask_ids`)
      .run(task.id, list.version, JSON.stringify(list.items), JSON.stringify(list.subtaskIds));
    this.engine.emit("task.updated", task.id, { checklistVersion: String(list.version) });
    return this.snapshotOf(task, list);
  }

  private append(task: Task, list: StoredChecklist, items: string[], subtasks: string[]) {
    if (list.items.length + items.length > MAX_CHECKLIST_ITEMS || list.subtaskIds.length + subtasks.length > MAX_SUBTASKS) {
      throw TodoCueError.validation("Too many checklist items or subtasks");
    }
    for (const title of items) list.items.push({ id: randomUUID(), title, checked: false });
    for (const title of subtasks) {
      const child = this.engine.createTask({ title, project: task.project, timezone: task.timezone }).task;
      list.subtaskIds.push(child.id);
    }
  }

  change(taskId: string, input: ChangeChecklist): ChecklistSnapshot {
    const { task, list } = this.editable(taskId, input);
    if (input.action === "add" || input.action === "addSubtask") {
      this.append(task, list, input.action === "add" ? [input.title] : [], input.action === "addSubtask" ? [input.title] : []);
    } else if (input.action === "detach" || input.action === "checkSubtask") {
      if (!list.subtaskIds.includes(input.id)) throw TodoCueError.notFound("subtask", input.id);
      if (input.action === "detach") {
        list.subtaskIds = list.subtaskIds.filter((id) => id !== input.id);
      } else {
        const child = this.engine.getTask(input.id);
        verifyVersion(child.id, input.expectedChildVersion, child.version);
        if (child.status !== "todo" && child.status !== "done") throw TodoCueError.invalidState("Subtask is not active");
        if (input.checked) this.engine.completeTask(child.id, { expectedVersion: child.version });
        else this.engine.reopenTask(child.id, { expectedVersion: child.version });
      }
    } else {
      const item = list.items.find((candidate) => candidate.id === input.id);
      if (!item) throw TodoCueError.notFound("checklist item", input.id);
      if (input.action === "check") item.checked = input.checked;
      else if (input.action === "rename") item.title = input.title;
      else list.items = list.items.filter((candidate) => candidate.id !== input.id);
    }
    return this.save(task, list);
  }

  apply(input: ApplyChecklist): ChecklistSnapshot {
    const key = input.requestId ? `checklists.apply:${input.requestId}` : null;
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const previous = key ? this.engine.idempotencyGet(key) : null;
    if (previous) {
      if (previous.requestHash !== hash) throw new TodoCueError(ErrorCodes.IDEMPOTENCY_MISMATCH, "This request id has already been used");
      return this.snapshot(previous.body);
    }
    const { template, target } = input;
    const { task, list } = target ? this.editable(target.taskId, target) : {
      task: this.engine.createTask({ title: template.title }).task,
      list: { version: 0, items: [], subtaskIds: [] },
    };
    this.append(task, list, template.items, template.subtasks);
    const result = this.save(task, list);
    if (key) this.engine.idempotencyPut(key, hash, 200, task.id);
    return result;
  }
}
