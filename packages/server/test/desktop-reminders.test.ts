import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FakeClock, MemoryNotifier, openDatabase, Scheduler, TaskEngine } from "@todocue/engine";
import type { DesktopReminderRef, RuntimeEvent } from "@todocue/shared";
import { buildApp } from "../src/app.js";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "todocue-edge-"));
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-12-11T10:00:00.000Z");
  const engine = new TaskEngine({ db, clock, timezone: "UTC" });
  const notifier = new MemoryNotifier();
  const scheduler = new Scheduler({ engine, notifier, home });
  const create = () => buildApp({ engine, notifier, scheduler, token: "test",
    doctorInfo: () => ({ home, databasePath: ":memory:", schemaVersion: 5, baseUrl: "http://test" }) });
  let app = create();
  const restart = async () => {
    await app.close();
    app = create();
    await app.ready();
  };
  onTestFinished(async () => {
    scheduler.stop();
    await app.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const headers = { authorization: "Bearer test" };
  const read = async (): Promise<DesktopReminderRef[]> =>
    (await app.inject({ method: "GET", url: "/v1/desktop/state", headers })).json().unhandled;
  const act = (id: string, action: string, payload: object) =>
    app.inject({ method: "POST", url: `/v1/tasks/${id}/${action}`, headers, payload });
  const policy = (payload: object) => app.inject({ method: "PATCH", url: "/v1/reminder-policy", headers, payload });
  const cues: RuntimeEvent[] = [];
  engine.onEvent(event => { if (event.type === "reminder.fired") cues.push(event); });
  return { engine, clock, scheduler, notifier, read, act, restart, policy, cues };
}

it("keeps every member of a grouped cue across retries and restart, and checks the displayed task version", async () => {
  const { engine, clock, scheduler, notifier, read, act, restart, cues } = fixture();
  const reminderAt = "2026-12-11T10:01:00.000Z";
  const first = engine.createTask({ title: "Outside Today", scheduledDate: "2026-12-14", reminderAt }).task;
  const urgent = engine.createTask({ title: "Private text", priority: "high", reminderAt }).task;
  const expected = [urgent, first].map(task => ({
    taskId: task.id, id: engine.listReminders({ taskId: task.id })[0]!.id, fireAt: reminderAt,
  }));
  expect(await read()).toEqual([]);
  clock.advance(60_000);
  expect(await read()).toEqual([]);
  notifier.failNext = "offline";
  await scheduler.tick();
  expect(cues).toHaveLength(1);
  expect(cues[0]?.related?.count).toBe("2");
  expect(await read()).toEqual(expected);
  clock.advance(30_000);
  await scheduler.tick();
  await restart();
  expect(cues).toHaveLength(1);
  expect(await read()).toEqual(expected);
  const changed = engine.updateTask(urgent.id, { title: "Edited" });
  expect((await act(urgent.id, "complete", { expectedVersion: urgent.version })).statusCode).toBe(409);
  expect(await read()).toEqual(expected);
  const done = await act(urgent.id, "complete", { expectedVersion: changed.version });
  expect(done.json().task.status).toBe("done");
  expect(await read()).toEqual(expected.slice(1));
  const snoozed = await act(first.id, "snooze", { expectedVersion: first.version, minutes: 17 });
  expect(snoozed.json().task).toMatchObject({ reminderAt: "2026-12-11T10:18:30.000Z", scheduledDate: first.scheduledDate });
  expect(await read()).toEqual([]);
  clock.advance(17 * 60_000);
  await scheduler.tick();
  expect(cues).toHaveLength(2);
  expect((await read())[0]?.id).not.toBe(expected[1]!.id);
  expect((await read())[0]?.taskId).toBe(first.id);
  engine.updateTask(first.id, { reminderAt: null });
  expect(await read()).toEqual([]);
});

it("never discloses the queue while private or quiet and never treats a preview or deferred row as delivered", async () => {
  const { engine, clock, scheduler, read, policy, cues, notifier } = fixture();
  const task = engine.createTask({ title: "Preview", priority: "medium", reminderAt: "2026-12-11T10:10:00Z" }).task;
  await scheduler.tick();
  expect(notifier.delivered).toHaveLength(1);
  expect(await read()).toEqual([]);
  await policy({ minutes: 30 });
  clock.advance(10 * 60_000);
  await scheduler.tick();
  expect(engine.unhandledReminders()).toEqual([]);
  expect(cues).toHaveLength(0);
  await policy({ until: null });
  await scheduler.tick();
  expect(cues).toHaveLength(1);
  expect((await read())[0]?.taskId).toBe(task.id);
  await policy({ privacy: true });
  expect(await read()).toEqual([]);
  await policy({ privacy: false, minutes: 30 });
  expect(await read()).toEqual([]);
  await policy({ until: null });
  expect(await read()).toHaveLength(1);
  engine.deleteTask(task.id);
  expect(await read()).toEqual([]);
});
