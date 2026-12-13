import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FakeClock, MemoryNotifier, openDatabase, Scheduler, TaskEngine } from "@todocue/engine";
import { buildApp } from "../src/app.js";

const headers = { authorization: "Bearer test" };

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-protection-api-"));
  const databasePath = path.join(home, "todocue.sqlite");
  const { db, schemaVersion } = openDatabase({ path: databasePath });
  const engine = new TaskEngine({ db, clock: new FakeClock("2026-09-07T01:00:00Z"), timezone: "UTC" });
  const notifier = new MemoryNotifier();
  const scheduler = new Scheduler({ engine, notifier });
  const app = buildApp({ engine, notifier, scheduler, token: "test",
    doctorInfo: () => ({ home, databasePath, schemaVersion, baseUrl: "http://test" }) });
  onTestFinished(async () => {
    scheduler.stop();
    await app.close();
    db.close();
    if (path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith("todocue-protection-api-")) {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  const status = async () => (await app.inject({ url: "/v1/protection", headers })).json();
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ url, method: "POST", headers, payload });
  return { app, engine, status, post };
}

it("requires authentication and explicit confirmations to safely restore a listed backup", async () => {
  const { app, engine, status, post } = fixture();
  expect((await app.inject({ url: "/v1/protection" })).statusCode).toBe(401);
  expect((await app.inject({ url: "/v1/backups", method: "POST" })).statusCode).toBe(401);
  expect((await post("/v1/backups", { path: "other.sqlite" })).statusCode).toBe(400);
  const { task } = engine.createTask({ title: "Before" });
  const result = await post("/v1/backups", {});
  expect(result.statusCode).toBe(201);
  const { backup } = result.json();
  const snapshot = await status();
  expect(snapshot).toMatchObject({ available: true, focusActive: false, backups: [backup] });
  const url = `/v1/backups/${backup.id}/restore`;
  expect((await post(url, { revision: snapshot.revision })).statusCode).toBe(400);
  engine.updateTask(task.id, { title: "After" });
  expect((await post(url, { confirm: true, revision: snapshot.revision })).statusCode).toBe(409);
  const revision = (await status()).revision;
  expect((await post(url, { confirm: true, revision, path: "other.sqlite" })).statusCode).toBe(400);
  expect((await post("/v1/backups/other.sqlite/restore", { confirm: true, revision })).statusCode).toBe(404);
  expect(engine.getTask(task.id).title).toBe("After");
  const restored = await post(url, { confirm: true, revision });
  expect(restored.statusCode).toBe(200);
  expect(restored.json()).toMatchObject({ safety: { kind: "safety" } });
  expect(engine.getTask(task.id).title).toBe("Before");
  expect((await status()).backups).toHaveLength(2);
});

it("keeps workflow context through both recovery paths without reactivating callbacks or stale writes", async () => {
  const { app, engine, status, post } = fixture();
  const { task } = engine.createTask({ title: "Release" });
  const url = `/v1/tasks/${task.id}/workflow`;
  const read = async () => (await app.inject({ url, headers })).json();
  const change = (expectedVersion: number, progress: string) => app.inject({
    method: "PATCH", url, headers, payload: { expectedVersion, context: { progress }, wait: "test" },
  });
  const original = (await change(0, "First")).json();
  expect(original.wait.status).toBe("waiting");
  const live = (await post("/v1/backups", {})).json().backup;
  const newer = (await change(original.version, "Second")).json();
  engine.deleteTask(task.id);
  const archived = (await post("/v1/backups", {})).json().backup;
  const restore = async (id: string) => {
    const response = await post(`/v1/backups/${id}/restore`, { confirm: true, revision: (await status()).revision });
    expect(response.statusCode).toBe(200);
  };
  await restore(live.id);
  expect(await read()).toMatchObject({ context: { progress: "First" }, wait: null });
  expect((await change(newer.version, "Stale")).statusCode).toBe(409);
  expect((await post(`${url}/events`, { waitId: original.wait.waitId, kind: "test" })).statusCode).toBe(409);
  await restore(archived.id);
  const deleted = (await status()).trash[0];
  expect((await post(`/v1/trash/${task.id}/restore`, { expectedVersion: deleted.version })).statusCode).toBe(200);
  expect(await read()).toMatchObject({ context: { progress: "Second" }, wait: null });
  expect(engine.db.prepare("SELECT 1 FROM trash_workflows").get()).toBeUndefined();
});

it("preserves task metadata across deletion and requires the current version to purge", async () => {
  const { app, engine, status, post } = fixture();
  const { task } = engine.createTask({ title: "Meeting" });
  const url = `/v1/trash/${task.id}`;
  const purge = (payload: Record<string, unknown>) => app.inject({ method: "DELETE", url, headers, payload });
  const settings = {
    [`focus.spent:${task.id}`]: "18000",
    [`planner.deferrals.${task.id}`]: "4",
    [`checklists.task.${task.id}`]: JSON.stringify({ version: 1, items: [], subtaskIds: [] }),
  };
  for (const [key, value] of Object.entries(settings)) engine.setSetting(key, value);
  engine.deleteTask(task.id);
  expect((await status()).trash).toMatchObject([{ id: task.id, version: task.version }]);
  for (const key of Object.keys(settings)) expect(engine.getSetting(key)).toBeNull();
  const backup = (await post("/v1/backups", {})).json().backup;
  expect((await post(`/v1/backups/${backup.id}/restore`, { confirm: true, revision: (await status()).revision })).statusCode).toBe(200);
  const version = (await status()).trash[0].version;
  expect((await post(`${url}/restore`, { expectedVersion: task.version })).statusCode).toBe(409);
  const restored = (await post(`${url}/restore`, { expectedVersion: version })).json().task;
  expect(restored.id).toBe(task.id);
  for (const [key, value] of Object.entries(settings)) expect(engine.getSetting(key)).toBe(value);
  engine.deleteTask(task.id);
  expect((await purge({ expectedVersion: restored.version })).statusCode).toBe(400);
  expect((await purge({ expectedVersion: version, confirm: true })).statusCode).toBe(409);
  expect((await purge({ expectedVersion: restored.version, confirm: true })).statusCode).toBe(200);
  expect((await status()).trash).toEqual([]);
  for (const key of Object.keys(settings)) expect(engine.getSetting("trash." + key)).toBeNull();
});
