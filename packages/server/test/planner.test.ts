import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ZodError } from "zod";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  bindFocusEngine, FakeClock, FocusStore, MemoryNotifier, openDatabase, TaskEngine, updateReminderPolicy,
} from "@todocue/engine";
import { PlannerSnapshot } from "@todocue/shared";
import { registerPlanner } from "../src/planner.js";

function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-planner-"));
  const file = path.join(home, "planner.json");
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-03-06T22:29:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "America/New_York" });
  const unbind = bindFocusEngine(home, engine);
  const notifier = new MemoryNotifier();
  function start() {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ZodError ? 400 : 500).send());
    registerPlanner(app, { engine, notifier, token: "test",
      doctorInfo: () => ({ home, databasePath: ":memory:", schemaVersion: 4, baseUrl: "http://test" }) });
    return app;
  }
  let app = start();
  onTestFinished(async () => {
    await app.close();
    unbind();
    db.close();
    vi.useRealTimers();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const url = "/v1/planner";
  return {
    engine, notifier, clock, home, file,
    read: async () => PlannerSnapshot.parse((await app.inject({ url })).json()),
    patch: (payload: object) => app.inject({ method: "PATCH", url, payload }),
    restart: async (delay = 0) => {
      await app.close();
      clock.advance(delay);
      app = start();
      await app.ready();
    },
  };
}

it("defaults off and refuses invalid planner settings without scheduling a wake", async () => {
  const { read, patch, file } = fixture();
  expect(await read()).toMatchObject({ settings: { enabled: false }, nextAt: null });
  for (const body of [{}, { time: "24:00" }, { workEnd: "18:60" }, { weekdays: [] }, { weekdays: [1, 1] },
    { weekdays: [0] }, { enabled: 1 }, { nextAt: "2026-03-06" }]) {
    expect((await patch(body)).statusCode).toBe(400);
  }
  expect(fs.existsSync(file)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("uses one wake, stores the next local workday across DST and never shows task titles", async () => {
  const { read, patch, file, clock, engine, notifier, restart } = fixture();
  engine.createTask({ title: "Confidential", scheduledDate: engine.today() });
  expect((await patch({ enabled: true, time: "17:30", weekdays: [1, 5] })).statusCode).toBe(200);
  expect((await read()).nextAt).toBe("2026-03-06T22:30:00.000Z");
  expect(vi.getTimerCount()).toBe(1);
  clock.advance(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notifier.delivered).toHaveLength(1);
  expect(JSON.stringify(notifier.delivered)).not.toContain("Confidential");
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
    nextAt: "2026-03-09T21:30:00.000Z", lastDate: "2026-03-06",
  });
  await restart();
  await patch({ time: "17:45" });
  expect((await read()).nextAt).toBe("2026-03-09T21:45:00.000Z");
  expect(notifier.delivered).toHaveLength(1);
  await patch({ enabled: false });
  expect((await read()).nextAt).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("fires within a minute of waking when the machine slept through the reminder time", async () => {
  const { patch, clock, notifier } = fixture();
  await patch({ enabled: true, time: "20:30", weekdays: [1, 2, 3, 4, 5] });
  await vi.advanceTimersByTimeAsync(30_000);
  clock.advance(3 * 3_600_000 + 5 * 60_000); // asleep past 20:30: the wall clock moved, monotonic timers did not
  expect(notifier.delivered).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(notifier.delivered).toHaveLength(1);
});

it("catches a persisted runtime wake once, never a missed previous day", async () => {
  const { patch, restart, notifier, read } = fixture();
  await patch({ enabled: true });
  await restart(65_000);
  await restart();
  expect(notifier.delivered).toHaveLength(1);
  await restart(4 * 86_400_000);
  expect(notifier.delivered).toHaveLength(1);
  expect((await read()).nextAt).toBe("2026-03-11T21:30:00.000Z");
});

it.each(["privacy", "quiet", "focus"])("checks %s at firing time and skips that day", async guard => {
  const { read, patch, clock, engine, notifier, home } = fixture();
  await patch({ enabled: true });
  if (guard === "focus") new FocusStore(engine).start({ minutes: 10 });
  else updateReminderPolicy(home, clock.now(), engine.timezone, guard === "privacy" ? { privacy: true } : { minutes: 30 });
  clock.advance(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notifier.delivered).toHaveLength(0);
  expect(await read()).toMatchObject({ nextAt: "2026-03-09T21:30:00.000Z", privacy: guard === "privacy" });
});

it("counts only committed forward local date changes and forgets deleted tasks", async () => {
  const { read, engine, restart } = fixture();
  const { task } = engine.createTask({ title: "Plan", scheduledDate: "2026-03-06" });
  engine.updateTask(task.id, { title: "Renamed" });
  engine.updateTask(task.id, { scheduledDate: null, scheduledAt: "2026-03-07T01:00:00Z" });
  expect((await read()).deferrals).toEqual({});
  engine.updateTask(task.id, { scheduledAt: "2026-03-07T14:00:00Z" });
  engine.updateTask(task.id, { scheduledAt: null, scheduledDate: "2026-03-10" });
  engine.updateTask(task.id, { scheduledDate: "2026-03-09" });
  await restart();
  expect((await read()).deferrals).toEqual({ [task.id]: 2 });
  engine.deleteTask(task.id);
  expect((await read()).deferrals).toEqual({});
  expect(engine.db.prepare("SELECT 1 FROM task_stats WHERE task_id = ?").get(task.id)).toBeUndefined();
});
