import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FakeClock, MemoryNotifier, openDatabase, TaskEngine } from "@todocue/engine";
import { MAX_CHECKLIST_ITEMS, MAX_SUBTASKS, type ChecklistSnapshot } from "@todocue/shared";
import { buildApp } from "../src/app.js";

const catalog = "/v1/checklists/templates";
const apply = "/v1/checklists/apply";
const pathFor = (id: string) => `/v1/tasks/${id}/checklist`;
const template = { title: "Weekly report", items: ["Gather metrics"], subtasks: ["Send report"] };
const initial = { expectedVersion: 0, expectedTaskVersion: 1 };

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "todocue-checklists-"));
  const databasePath = join(home, "checklists.db");
  const start = () => {
    const { db } = openDatabase({ path: databasePath });
    const engine = new TaskEngine({ db, timezone: "UTC", clock: new FakeClock("2026-03-06T22:29:00Z") });
    const app = buildApp({ engine, token: "test", notifier: new MemoryNotifier(),
      doctorInfo: () => ({ home, databasePath, schemaVersion: 4, baseUrl: "http://test" }) });
    return { app, engine, db };
  };
  let state = start();
  const close = async () => {
    await state.app.close();
    state.db.close();
  };
  onTestFinished(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    get engine() { return state.engine; },
    unauthenticated: () => state.app.inject({ url: catalog }),
    restart: async () => { await close(); state = start(); },
    request: async (url: string, payload?: object, status = 200) => {
      const method = !payload ? "GET" : url === apply ? "POST" : "PATCH";
      const response = await state.app.inject({ method, url, payload, headers: { authorization: "Bearer test" } });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    },
  };
}

it("protects, validates and persists the versioned template catalog independently from tasks", async () => {
  const runtime = fixture();
  const { request } = runtime;
  expect((await runtime.unauthenticated()).statusCode).toBe(401);
  expect(await request(catalog)).toEqual({ version: 0, templates: [] });
  const save = { action: "save", expectedVersion: 0, template };
  await request(catalog, { ...save, template: { ...template, items: [], subtasks: [] } }, 400);
  await request(catalog, { ...save, template: { ...template, title: " " } }, 400);
  const saved = await request(catalog, save);
  const id = saved.templates[0].id;
  expect(saved).toEqual({ version: 1, templates: [{ ...template, id }] });
  await runtime.restart();
  expect(await request(catalog)).toEqual(saved);
  expect((await request(catalog, save, 409)).error.code).toBe("VERSION_CONFLICT");
  const renamed = { ...template, title: " 新周报 " };
  expect(await request(catalog, { ...save, expectedVersion: 1, id, template: renamed })).toMatchObject({
    version: 2, templates: [{ id, title: "新周报" }],
  });
  await request(catalog, { action: "delete", id: randomUUID(), expectedVersion: 2 }, 404);
  expect(await request(catalog, { action: "delete", id, expectedVersion: 2 })).toEqual({ version: 3, templates: [] });
  expect(runtime.engine.listTasks()).toHaveLength(0);
});

it("creates a parent and real child exactly once across restarts and preserves independent tick state", async () => {
  const runtime = fixture();
  const { request } = runtime;
  const body = { template, requestId: randomUUID() };
  const created: ChecklistSnapshot = await request(apply, body);
  const path = pathFor(created.task.id);
  expect(created).toMatchObject({ version: 1, task: { title: template.title }, items: [{ checked: false }],
    subtasks: [{ title: "Send report" }], progress: { done: 0, total: 2 } });
  const tick = { ...initial, expectedVersion: 1, action: "check", id: created.items[0]!.id, checked: true };
  const changed = await request(path, tick);
  expect(changed.progress).toEqual({ done: 1, total: 2 });
  await runtime.restart();
  expect(await request(path)).toEqual(changed);
  expect(await request(apply, body)).toEqual(changed);
  expect(runtime.engine.listTasks()).toHaveLength(2);
  await request(apply, { ...body, template: { ...template, title: "Different" } }, 422);
  await request(path, tick, 409);
  expect((await request(path, { ...tick, expectedVersion: 2, checked: false })).progress.done).toBe(0);
  expect(runtime.engine.getTask(created.task.id).version).toBe(1);
});

it("appends without replacing notes, schedule or checks; stale task and list revisions cannot append", async () => {
  const { engine, request } = fixture();
  const task = engine.createTask({ title: "Original", notes: "Keep", project: "Work", timezone: "Asia/Shanghai", scheduledDate: "2026-03-09" }).task;
  const path = pathFor(task.id);
  expect((await request(path)).version).toBe(0);
  const list = await request(path, { ...initial, action: "add", title: "First" });
  const id = list.items[0].id;
  await request(path, { ...initial, expectedVersion: 1, action: "rename", id, title: "Renamed" });
  await request(path, { ...initial, expectedVersion: 2, action: "check", id, checked: true });
  const target = { ...initial, taskId: task.id, expectedVersion: 3 };
  const body = { template, target, requestId: randomUUID() };
  const appended = await request(apply, body);
  expect(await request(apply, body)).toEqual(appended);
  expect(appended.task).toEqual(task);
  expect(appended.items[0]).toEqual({ id, title: "Renamed", checked: true });
  expect(appended.subtasks[0]).toMatchObject({ project: "Work", timezone: task.timezone, scheduledDate: null });
  await request(apply, { template, target }, 409);
  await request(path, { ...initial, expectedVersion: 4, action: "remove", id });
  engine.updateTask(task.id, { title: "Outside change" });
  await request(apply, { template, target: { ...target, expectedVersion: 5 } }, 409);
  expect(engine.listTasks()).toHaveLength(2);
  const done = engine.completeTask(task.id);
  const closed = await request(path, { action: "add", title: "No", expectedVersion: 5, expectedTaskVersion: done.version }, 409);
  expect(closed.error.code).toBe("INVALID_STATE");
});

it("tracks child lifecycle and guards unrelated, stale and detached task IDs", async () => {
  const { engine, request } = fixture();
  const parent = engine.createTask({ title: "Parent" }).task;
  const path = pathFor(parent.id);
  const child = (await request(path, { ...initial, action: "addSubtask", title: "Child" })).subtasks[0];
  const tick = { ...initial, action: "checkSubtask", expectedVersion: 1, id: child.id, checked: true, expectedChildVersion: child.version };
  await request(path, { ...tick, id: parent.id }, 404);
  const edited = engine.updateTask(child.id, { title: "Edited" });
  await request(path, tick, 409);
  expect(engine.getTask(child.id).status).toBe("todo");
  const completed = await request(path, { ...tick, expectedChildVersion: edited.version });
  expect(completed.progress).toEqual({ done: 1, total: 1 });
  expect(engine.getTask(child.id).status).toBe("done");
  expect((await request(path, { ...tick, checked: false, expectedVersion: 2, expectedChildVersion: completed.subtasks[0].version })).progress.done).toBe(0);
  engine.completeTask(child.id);
  expect((await request(path)).progress.done).toBe(1);
  const deleted = engine.deleteTask(child.id);
  expect(await request(path)).toMatchObject({ unavailableSubtaskIds: [child.id], subtasks: [], progress: { done: 0, total: 0 } });
  engine.restoreTask(child.id, deleted.version);
  expect((await request(path)).progress.done).toBe(1);
  const detached = await request(path, { ...initial, expectedVersion: 3, action: "detach", id: child.id });
  expect(detached.progress.total).toBe(0);
  expect(engine.getTask(child.id).status).toBe("done");
  await request(path, { ...tick, expectedVersion: 4 }, 404);
});

it("enforces combined bounds and rejects malformed storage without overwriting data", async () => {
  const { engine, request } = fixture();
  await request(apply, { template: { ...template, subtasks: Array(MAX_SUBTASKS + 1).fill("Child") } }, 400);
  await request(apply, { template: { ...template, items: ["One\nTwo"] } }, 400);
  const full = await request(apply, { template: { ...template, items: Array(MAX_CHECKLIST_ITEMS).fill("Step"), subtasks: [] } });
  await request(apply, { template, target: { ...initial, taskId: full.task.id, expectedVersion: 1 } }, 400);
  expect(engine.listTasks()).toHaveLength(1);
  const row = () => engine.db.prepare("SELECT items FROM task_checklists WHERE task_id = ?").pluck().get(full.task.id);
  engine.db.prepare("UPDATE task_checklists SET items = 'corrupt' WHERE task_id = ?").run(full.task.id);
  await request(pathFor(full.task.id), { ...initial, action: "add", title: "No" }, 500);
  expect(row()).toBe("corrupt");
});

it("keeps the checklist through trash and restore but clears it on permanent removal", async () => {
  const { engine, request } = fixture();
  const created = await request(apply, { template });
  const id = created.task.id;
  const deleted = engine.deleteTask(id);
  await request(pathFor(id), undefined, 404);
  engine.restoreTask(id, deleted.version);
  expect((await request(pathFor(id))).items).toEqual(created.items);
  const removed = engine.deleteTask(id);
  engine.purgeTask(id, removed.version);
  for (const table of ["task_checklists", "trash_task_checklists"]) {
    expect(engine.db.prepare(`SELECT 1 FROM ${table} WHERE task_id = ?`).get(id)).toBeUndefined();
  }
  expect(engine.getTask(created.subtasks[0].id).status).toBe("todo");
});

it("rolls back tasks, idempotency and events when a checklist cannot be stored", async () => {
  const { engine, request } = fixture();
  const listener = vi.fn();
  engine.onEvent(listener);
  const body = { template, requestId: randomUUID() };
  const prepare = engine.statement;
  const failing = vi.spyOn(engine, "statement").mockImplementation((sql) => {
    if (sql.startsWith("INSERT INTO task_checklists")) throw new Error("disk full");
    return prepare(sql);
  });
  await request(apply, body, 500);
  failing.mockRestore();
  expect(listener).not.toHaveBeenCalled();
  expect(engine.listTasks()).toHaveLength(0);
  const saved = await request(apply, body);
  expect(engine.listTasks()).toHaveLength(2);
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "task.updated", id: saved.task.id }));
});
