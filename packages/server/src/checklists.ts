import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  API_PREFIX, ApplyChecklist, ChangeChecklist, ChangeChecklistTemplate, ChecklistItem, ChecklistTemplates,
  ErrorCodes, MAX_CHECKLIST_ITEMS, MAX_CHECKLIST_TEMPLATES, MAX_SUBTASKS, TodoCueError, isTodoCueError,
  type ChecklistSnapshot, type Task,
} from "@todocue/shared";
import type { TaskEngine } from "@todocue/engine";
import type { AppOptions } from "./app.js";

const templatesKey = "checklists.templates";
const taskKey = (id: string) => `checklists.task.${id}`;
const StoredChecklist = z.object({
  version: z.number().int().nonnegative(),
  items: z.array(ChecklistItem).max(MAX_CHECKLIST_ITEMS),
  subtaskIds: z.array(z.string().min(1).max(100)).max(MAX_SUBTASKS),
}).strict();
type StoredChecklist = z.infer<typeof StoredChecklist>;

function readSetting<Value>(engine: TaskEngine, key: string, schema: z.ZodType<Value>, initial: Value): Value {
  const stored = engine.getSetting(key);
  if (stored === null) return initial;
  try {
    return schema.parse(JSON.parse(stored));
  } catch {
    throw new TodoCueError(ErrorCodes.INTERNAL, "Stored checklist data is invalid; no changes were made");
  }
}

function verifyVersion(id: string, expected: number, current: number) {
  if (current !== expected) throw TodoCueError.conflict(id, expected, current);
}

function readList(engine: TaskEngine, parent: Task): StoredChecklist {
  const list = readSetting(engine, taskKey(parent.id), StoredChecklist, { version: 0, items: [], subtaskIds: [] });
  if (list.subtaskIds.includes(parent.id) || new Set(list.subtaskIds).size !== list.subtaskIds.length
    || new Set(list.items.map((item) => item.id)).size !== list.items.length) {
    throw new TodoCueError(ErrorCodes.INTERNAL, "Invalid checklist references");
  }
  return list;
}

function editable(engine: TaskEngine, taskId: string, target: { expectedVersion: number; expectedTaskVersion: number }) {
  const task = engine.getTask(taskId);
  verifyVersion(task.id, target.expectedTaskVersion, task.version);
  if (task.status !== "todo") throw TodoCueError.invalidState("Reopen this task before editing its checklist");
  const list = readList(engine, task);
  verifyVersion(taskKey(task.id), target.expectedVersion, list.version);
  return { task, list };
}

function snapshot(engine: TaskEngine, task: Task, list: StoredChecklist): ChecklistSnapshot {
  const subtasks: Task[] = [];
  const unavailableSubtaskIds: string[] = [];
  for (const id of list.subtaskIds) {
    try {
      subtasks.push(engine.getTask(id));
    } catch (error) {
      if (!isTodoCueError(error) || error.code !== ErrorCodes.NOT_FOUND) throw error;
      unavailableSubtaskIds.push(id);
    }
  }
  const total = list.items.length + subtasks.filter((child) => child.status === "todo" || child.status === "done").length;
  const done = list.items.filter((item) => item.checked).length + subtasks.filter((child) => child.status === "done").length;
  return { task, version: list.version, items: list.items, subtasks, unavailableSubtaskIds, progress: { done, total } };
}

function saveList(engine: TaskEngine, task: Task, list: StoredChecklist) {
  list.version++;
  engine.setSetting(taskKey(task.id), JSON.stringify(list));
  engine.emit("task.updated", task.id, { checklistVersion: String(list.version) });
  return snapshot(engine, task, list);
}

function append(engine: TaskEngine, task: Task, list: StoredChecklist, items: string[], subtasks: string[]) {
  if (list.items.length + items.length > MAX_CHECKLIST_ITEMS || list.subtaskIds.length + subtasks.length > MAX_SUBTASKS) {
    throw TodoCueError.validation("Too many checklist items or subtasks");
  }
  for (const title of items) list.items.push({ id: randomUUID(), title, checked: false });
  for (const title of subtasks) {
    const child = engine.createTask({ title, project: task.project, timezone: task.timezone }).task;
    list.subtaskIds.push(child.id);
  }
}

function changeList(engine: TaskEngine, taskId: string, input: ChangeChecklist) {
  const { task, list } = editable(engine, taskId, input);
  if (input.action === "add" || input.action === "addSubtask") {
    append(engine, task, list, input.action === "add" ? [input.title] : [], input.action === "addSubtask" ? [input.title] : []);
  } else if (input.action === "detach" || input.action === "checkSubtask") {
    if (!list.subtaskIds.includes(input.id)) throw TodoCueError.notFound("subtask", input.id);
    if (input.action === "detach") {
      list.subtaskIds = list.subtaskIds.filter((id) => id !== input.id);
    } else {
      const child = engine.getTask(input.id);
      verifyVersion(child.id, input.expectedChildVersion, child.version);
      if (child.status !== "todo" && child.status !== "done") throw TodoCueError.invalidState("Subtask is not active");
      if (input.checked) engine.completeTask(child.id, { expectedVersion: child.version });
      else engine.reopenTask(child.id, { expectedVersion: child.version });
    }
  } else {
    const item = list.items.find((candidate) => candidate.id === input.id);
    if (!item) throw TodoCueError.notFound("checklist item", input.id);
    if (input.action === "check") item.checked = input.checked;
    else if (input.action === "rename") item.title = input.title;
    else list.items = list.items.filter((candidate) => candidate.id !== input.id);
  }
  return saveList(engine, task, list);
}

function applyTemplate(engine: TaskEngine, input: ApplyChecklist) {
  const key = input.requestId ? `checklists.apply:${input.requestId}` : null;
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const previous = key ? engine.idempotencyGet(key) : null;
  if (previous) {
    if (previous.requestHash !== hash) throw new TodoCueError(ErrorCodes.IDEMPOTENCY_MISMATCH, "This request id has already been used");
    const task = engine.getTask(previous.body);
    return snapshot(engine, task, readList(engine, task));
  }
  const { template, target } = input;
  const { task, list } = target ? editable(engine, target.taskId, target) : {
    task: engine.createTask({ title: template.title }).task,
    list: { version: 0, items: [], subtaskIds: [] },
  };
  append(engine, task, list, template.items, template.subtasks);
  const result = saveList(engine, task, list);
  if (key) engine.idempotencyPut(key, hash, 200, task.id);
  return result;
}

export function registerChecklists(app: FastifyInstance, { engine }: Pick<AppOptions, "engine">) {
  const templatesUrl = `${API_PREFIX}/checklists/templates`;
  const listUrl = `${API_PREFIX}/tasks/:id/checklist`;
  const templates = () => readSetting(engine, templatesKey, ChecklistTemplates, { version: 0, templates: [] });
  app.get(templatesUrl, async () => templates());
  app.patch(templatesUrl, async (request) => {
    const input = ChangeChecklistTemplate.parse(request.body);
    return engine.tx(() => {
      const catalog = templates();
      verifyVersion(templatesKey, input.expectedVersion, catalog.version);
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
      engine.setSetting(templatesKey, JSON.stringify(catalog));
      engine.emit("task.updated", null, { checklistTemplatesVersion: String(catalog.version) });
      return catalog;
    });
  });
  app.post(`${API_PREFIX}/checklists/apply`, async (request) => {
    const input = ApplyChecklist.parse(request.body);
    return engine.tx(() => applyTemplate(engine, input));
  });
  app.get<{ Params: { id: string } }>(listUrl, async (request) => engine.tx(() => {
    const task = engine.getTask(request.params.id);
    return snapshot(engine, task, readList(engine, task));
  }));
  app.patch<{ Params: { id: string } }>(listUrl, async (request) => {
    const input = ChangeChecklist.parse(request.body);
    return engine.tx(() => changeList(engine, request.params.id, input));
  });
}
