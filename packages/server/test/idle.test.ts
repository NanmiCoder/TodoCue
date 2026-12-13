import { get, type IncomingMessage } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { FakeClock, MemoryNotifier, openDatabase, Scheduler, TaskEngine } from "@todocue/engine";
import type { DoctorReport } from "@todocue/shared";
import { buildApp } from "../src/app.js";

const headers = { authorization: "Bearer test" };

function fixture() {
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-09-07T01:00:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "Asia/Shanghai" });
  const notifier = new MemoryNotifier();
  const scheduler = new Scheduler({ engine, notifier });
  const app = buildApp({ engine, notifier, scheduler, token: "test",
    doctorInfo: () => ({ home: "test", databasePath: ":memory:", schemaVersion: 4, baseUrl: "http://test" }) });
  onTestFinished(async () => {
    scheduler.stop();
    await app.close();
    vi.restoreAllMocks();
    db.close();
  });
  return { app, engine, scheduler, clock };
}

it("reports intentional idle time as healthy and a stalled deadline as an error", async () => {
  const { app, engine, scheduler, clock } = fixture();
  engine.createTask({ title: "later", reminderAt: "2026-09-07T01:10:00Z" });
  scheduler.start();
  await scheduler.tick();
  const doctor = async () => (await app.inject({ url: "/v1/doctor", headers })).json<DoctorReport>();
  clock.advance(120_000);
  const idle = await doctor();
  expect(idle.reminders?.lastTickAt).toBe("2026-09-07T01:00:00.000Z");
  expect(idle.checks.find((check) => check.name === "reminderDelivery")).toMatchObject({ ok: true, level: "ok" });
  clock.set("2026-09-07T01:11:01Z");
  const late = await doctor();
  expect(late.checks.find((check) => check.name === "reminderDelivery")).toMatchObject({ ok: false, level: "error" });
});

it("replays idle events and keeps one SSE heartbeat only while connected", async () => {
  const start = vi.spyOn(globalThis, "setInterval");
  const stop = vi.spyOn(globalThis, "clearInterval");
  const heartbeats = () => start.mock.results.filter((_, index) => start.mock.calls[index]![1] === 15_000);
  const { app, engine } = fixture();
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const { task } = engine.createTask({ title: "idle" });
  expect(heartbeats()).toHaveLength(0);
  const connect = async () => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(`${base}/v1/events`, { agent: false, headers: { ...headers, "Last-Event-ID": "0" } }, resolve).on("error", reject);
    });
    let frames = "";
    for await (const chunk of response.iterator({ destroyOnReturn: false })) {
      frames += chunk;
      if (frames.includes("event: runtime.started")) break;
    }
    expect(frames).toContain("event: task.created");
    expect(frames).toContain(task.id);
    expect(frames).toContain("event: runtime.started");
    return response;
  };
  const first = await connect(), second = await connect();
  expect(heartbeats()).toHaveLength(1);
  const timer = heartbeats()[0]!.value;
  first.destroy();
  expect(stop).not.toHaveBeenCalledWith(timer);
  second.destroy();
  await expect.poll(() => stop.mock.calls.some(([handle]) => handle === timer)).toBe(true);
});
