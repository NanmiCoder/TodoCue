import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { FakeClock, FocusStore, getFocusState, openDatabase, TaskEngine } from "../src/index.js";
import { makeEngine } from "./helpers.js";

function fixture() {
  const { db, engine, clock } = makeEngine();
  const store = new FocusStore(engine);
  onTestFinished(() => { db.close(); });
  return { engine, clock, store };
}

function token(store: FocusStore) {
  const { id, version } = store.snapshot().active!;
  return { id, expectedVersion: version };
}

it("counts partial seconds across pauses and extensions and separates task totals from session duration", () => {
  const { engine, clock, store } = fixture();
  const { task } = engine.createTask({ title: "Review", estimateMinutes: 10 });
  store.start({ taskId: task.id, minutes: 15 });
  const first = token(store);
  clock.advance(29_750);
  store.act("pause", first);
  clock.advance(60_000);
  expect(() => store.act("resume", first)).toThrow(/version conflict/);
  expect(() => store.start({ minutes: 25 })).toThrow();
  store.act("extend", { ...token(store), minutes: 5 });
  expect(store.snapshot().active).toMatchObject({ paused: true, pausedBy: "user", remainingSeconds: 1171, endsAt: null });
  store.act("resume", token(store));
  clock.advance(250);
  expect(store.estimates()).toEqual({ estimates: { [task.id]: 10 }, spentMinutes: { [task.id]: 0.5 } });
  store.act("finish", token(store));
  expect(store.snapshot().last).toMatchObject({ elapsedSeconds: 30, durationSeconds: 1200, reason: "finished" });
  expect(engine.getTask(task.id).status).toBe("todo");
  expect(store.claimAlert()).toBeUndefined();
  store.start({ taskId: task.id, minutes: 1 });
  expect(() => store.act("finish", first)).toThrow();
  clock.advance(75_000);
  store.reconcile();
  store.reconcile();
  expect(store.snapshot().last).toMatchObject({ elapsedSeconds: 60, spentSeconds: 90, reason: "elapsed" });
  expect(store.estimates().spentMinutes[task.id]).toBe(1.5);
});

it("backs out only the current active idle segment and ignores old, duplicate or disabled away signals", () => {
  const { clock, store } = fixture();
  store.start({ minutes: 25, language: "en" });
  clock.advance(210_000);
  store.away(180);
  store.away(180);
  expect(store.snapshot().active).toMatchObject({ title: "Free focus", taskId: null, pausedBy: "away", elapsedSeconds: 30, version: 2 });
  store.act("resume", token(store));
  store.away(180);
  expect(store.snapshot().active?.paused).toBe(false);
  clock.advance(30_000);
  store.away(0);
  expect(store.snapshot().active?.elapsedSeconds).toBe(60);
  store.act("finish", token(store));
  store.start({ minutes: 7, autoPause: false });
  clock.advance(190_000);
  store.away(180);
  expect(store.snapshot().active).toMatchObject({ elapsedSeconds: 190, paused: false });
  expect(store.estimates()).toEqual({ estimates: {}, spentMinutes: {} });
});

it("does not resurrect a completed short timer on an away callback or a stale wake observation", () => {
  const { clock, store } = fixture();
  store.start({ minutes: 1 });
  const short = store.snapshot().active!;
  clock.advance(180_000);
  store.away(180);
  store.reconcile();
  expect(store.snapshot()).toMatchObject({ active: null, last: { reason: "elapsed", endedAt: short.endsAt, elapsedSeconds: 60 } });
  store.start({ minutes: 45 });
  store.away(180, short);
  expect(store.snapshot().active?.paused).toBe(false);
});

it("stops for closed tasks and keeps time through trash and restore, but removes it on purge", () => {
  const { clock, store, engine } = fixture();
  const { task } = engine.createTask({ title: "Review" });
  store.start({ minutes: 25, taskId: task.id });
  clock.advance(60_000);
  engine.completeTask(task.id);
  store.reconcile();
  expect(store.snapshot()).toMatchObject({ active: null, last: { reason: "task", elapsedSeconds: 60 } });
  expect(() => store.start({ minutes: 25, taskId: task.id })).toThrow();
  engine.reopenTask(task.id);
  store.start({ minutes: 25, taskId: task.id });
  clock.advance(30_000);
  const trashed = engine.deleteTask(task.id);
  store.reconcile(task.id);
  expect(store.snapshot()).toEqual({ active: null, last: null });
  expect(store.estimates().spentMinutes).toEqual({});
  expect(engine.db.prepare("SELECT focus_spent_ms FROM trash_task_stats WHERE task_id = ?").pluck().get(task.id)).toBe(90_000);
  engine.restoreTask(task.id, trashed.version);
  expect(store.estimates().spentMinutes[task.id]).toBe(1.5);
  const removed = engine.deleteTask(task.id);
  engine.purgeTask(task.id, removed.version);
  store.reconcile(task.id);
  expect(engine.db.prepare("SELECT 1 FROM task_stats WHERE task_id = ?").get(task.id)).toBeUndefined();
  expect(engine.db.prepare("SELECT 1 FROM trash_task_stats WHERE task_id = ?").get(task.id)).toBeUndefined();
});

it("recovers from disk and claims an expired session only once across connections", () => {
  const home = mkdtempSync(join(tmpdir(), "todocue-focus-"));
  const path = join(home, "todocue.sqlite");
  const clock = new FakeClock(new Date());
  const connections: TaskEngine[] = [];
  function open() {
    const { db } = openDatabase({ path });
    const engine = new TaskEngine({ db, clock, timezone: "UTC" });
    connections.push(engine);
    return new FocusStore(engine);
  }
  onTestFinished(() => {
    for (const engine of connections) if (engine.db.open) engine.db.close();
    rmSync(home, { recursive: true, force: true });
  });
  expect(getFocusState(home)).toBeNull();
  const original = open();
  original.start({ minutes: 60 });
  const first = token(original);
  connections[0]!.db.close();
  expect(getFocusState(home)).toMatchObject({ id: first.id, paused: false });
  clock.advance(300_000);
  const resumed = open();
  resumed.act("pause", first);
  expect(getFocusState(home)).toMatchObject({ id: first.id, paused: true, remainingSeconds: 3300 });
  const other = open();
  expect(() => other.act("extend", { ...first, minutes: 10 })).toThrow(/version conflict/);
  other.act("resume", token(other));
  clock.advance(3_300_000);
  resumed.reconcile();
  other.reconcile();
  expect(resumed.claimAlert()?.id).toBe(first.id);
  expect(other.claimAlert()).toBeUndefined();
  resumed.acknowledgeAlert(first.id);
  clock.advance(60_000);
  expect(other.claimAlert()).toBeUndefined();
  expect(getFocusState(home)).toBeNull();
});
