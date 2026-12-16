import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FakeClock, getFocusState, MemoryNotifier, openDatabase, TaskEngine, updateReminderPolicy } from "@todocue/engine";
import { buildApp } from "../src/app.js";

const headers = { authorization: "Bearer test" };
const url = "/v1/focus";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "todocue-focus-api-"));
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-09-07T01:00:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "UTC" });
  const notifier = new MemoryNotifier();
  function create() {
    return buildApp({ engine, notifier, token: "test",
      doctorInfo: () => ({ home, databasePath: ":memory:", schemaVersion: 4, baseUrl: "http://test" }) });
  }
  let app = create();
  onTestFinished(async () => {
    await app.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const get = (path = "") => app.inject({ method: "GET", url: url + path, headers });
  const post = (path: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `${url}/${path}`, headers, payload });
  async function restart() {
    await app.close();
    app = create();
    await app.ready();
  }
  return { app, get, post, restart, clock, engine, notifier, home };
}

it("authenticates the desktop snapshot and redacts focus titles under the reminder policy", async () => {
  const { app, engine, post, clock } = fixture();
  const path = "/v1/desktop/state";
  const state = async () => (await app.inject({ method: "GET", url: path, headers })).json();
  expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(401);
  expect(await state()).toEqual({ privacy: false, quiet: false, focus: null, unhandled: [] });
  const { task } = engine.createTask({ title: "Internal review" });
  const { active } = (await post("start", { taskId: task.id, minutes: 15, autoPause: true })).json();
  clock.advance(10_000);
  expect(await state()).toEqual({ privacy: false, quiet: true, unhandled: [],
    focus: { title: task.title, paused: false, autoPause: true, remainingSeconds: 890 } });
  await post("pause", { id: active.id, expectedVersion: active.version });
  expect((await state()).quiet).toBe(false);
  const response = await app.inject({ method: "PATCH", url: "/v1/reminder-policy", headers, payload: { privacy: true, minutes: 30 } });
  expect(response.statusCode).toBe(200);
  expect(await state()).toEqual({ privacy: true, quiet: true, unhandled: [],
    focus: { title: "", paused: true, autoPause: true, remainingSeconds: 890 } });
  clock.advance(30 * 60_000);
  expect((await state()).quiet).toBe(false);
});

it("authenticates reads, validates writes and reuses the task estimate without redundant updates", async () => {
  const { app, engine, get, post, clock } = fixture();
  const { task } = engine.createTask({ title: "Plan" });
  const put = (minutes: unknown) => app.inject({ method: "PUT", url: `${url}/estimates/${task.id}`, headers, payload: { minutes } });
  expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
  for (const minutes of [0, 0.5, 1441, "25"]) expect((await post("start", { minutes })).statusCode).toBe(400);
  expect((await post("start", { taskId: "absent", minutes: 15 })).statusCode).toBe(404);
  expect((await post("start", { minutes: 15, title: "untrusted" })).statusCode).toBe(400);
  expect((await post("away", { seconds: -1 })).statusCode).toBe(400);
  for (const minutes of [null, 2.5, 43201, -1]) expect((await put(minutes)).statusCode).toBe(400);
  expect((await put(45)).statusCode).toBe(200);
  expect((await put(45)).statusCode).toBe(200);
  expect(engine.getTask(task.id)).toMatchObject({ estimateMinutes: 45, version: task.version + 1 });
  expect((await post("start", { taskId: task.id, minutes: 7 })).json().active.estimateMinutes).toBe(45);
  clock.advance(90_000);
  expect((await get("/estimates")).json()).toEqual({ estimates: { [task.id]: 45 }, spentMinutes: { [task.id]: 1.5 } });
  engine.completeTask(task.id);
  expect((await get()).json()).toMatchObject({ active: null, last: { elapsedSeconds: 90, reason: "task" } });
});

it("serializes racing sessions and transitions, exposing the same state to widgets and reminder policy", async () => {
  const { home, engine, post, clock, notifier } = fixture();
  const changes: string[] = [];
  engine.onEvent(event => { changes.push(`${event.type}:${event.id}`); });
  const responses = await Promise.all([post("start", { minutes: 25 }), post("start", { minutes: 25 })]);
  expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const { id } = getFocusState(home)!;
  expect(changes).toContain(`focus.updated:${id}`);
  expect(changes).toContain("reminder.updated:focus");
  clock.advance(240_000);
  expect((await post("away", { seconds: 180 })).json().active).toMatchObject({ paused: true, elapsedSeconds: 60, version: 2 });
  expect((await post("resume", { id, expectedVersion: 1 })).statusCode).toBe(409);
  expect((await post("resume", { id, expectedVersion: 2 })).statusCode).toBe(200);
  const extend = () => post("extend", { id, expectedVersion: 3, minutes: 5 });
  const attempts = await Promise.all([extend(), extend()]);
  expect(attempts.map(response => response.statusCode).sort()).toEqual([200, 409]);
  expect(getFocusState(home)?.remainingSeconds).toBe(1740);
  expect((await post("pause", { id, expectedVersion: 4 })).statusCode).toBe(200);
  expect((await post("finish", { id, expectedVersion: 5 })).json().last.reason).toBe("finished");
  expect(getFocusState(home)).toBeNull();
  expect(notifier.delivered).toHaveLength(0);
});

it("delivers once at the deadline without a client polling and never restarts on a late away signal", async () => {
  const { clock, notifier, post, get } = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(clock.now());
  vi.spyOn(clock, "now").mockImplementation(() => new Date());
  const { active } = (await post("start", { minutes: 1, language: "en" })).json();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(notifier.delivered).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(notifier.delivered).toMatchObject([{ id: `todocue-focus-${active.id}`, title: "Focus complete", sound: true }]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect((await post("away", { seconds: 180 })).json().active).toBeNull();
  expect((await get()).json().last.elapsedSeconds).toBe(60);
  expect(notifier.delivered).toHaveLength(1);
});

it("excludes sleep crossing a deadline while preserving pre-sleep time", async () => {
  const { clock, notifier, post, get } = fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  await post("start", { minutes: 15 });
  clock.advance(10_000);
  await get();
  clock.advance(1_800_000);
  vi.setSystemTime(Date.now() + 1_800_000);
  expect((await get()).json().active).toMatchObject({ elapsedSeconds: 10, remainingSeconds: 890, pausedBy: "away" });
  expect(notifier.delivered).toHaveLength(0);
});

it("keeps the original deadline through sleep when automatic pausing is disabled", async () => {
  const { clock, notifier, post, get } = fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  const { active } = (await post("start", { minutes: 15, autoPause: false })).json();
  clock.advance(1_800_000);
  vi.setSystemTime(Date.now() + 1_800_000);
  expect((await get()).json()).toMatchObject({ active: null, last: { elapsedSeconds: 900, endedAt: active.endsAt } });
  expect(notifier.delivered).toHaveLength(1);
});

it("retries missed alerts after restarting, hides private task names and suppresses stale alerts", async () => {
  const { home, clock, notifier, post, get, restart, engine } = fixture();
  const { task } = engine.createTask({ title: "Private work" });
  updateReminderPolicy(home, clock.now(), "UTC", { privacy: true });
  await post("start", { taskId: task.id, minutes: 1 });
  clock.advance(61_000);
  notifier.failNext = "offline";
  await restart();
  expect(notifier.delivered).toHaveLength(0);
  clock.advance(60_000);
  await get();
  await restart();
  expect(notifier.delivered).toMatchObject([{ title: "专注时间到", body: "休息一下吧。" }]);
  expect(JSON.stringify(notifier.delivered)).not.toContain(task.title);
  await post("start", { minutes: 1 });
  clock.advance(4_000_000);
  await restart();
  expect((await get()).json().active).toBeNull();
  expect(notifier.delivered).toHaveLength(1);
});
