import Fastify from "fastify";
import { expect, it, onTestFinished } from "vitest";
import { ZodError } from "zod";
import { FakeClock, openDatabase, TaskEngine } from "@todocue/engine";
import { InboxReminder, isTodoCueError, type Task } from "@todocue/shared";
import { registerInbox } from "../src/inbox.js";

function fixture() {
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-09-07T01:00:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "UTC" });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isTodoCueError(error)) return reply.code(error.httpStatus).send(error.toBody());
    return reply.code(error instanceof ZodError ? 400 : 500).send();
  });
  registerInbox(app, { engine });
  onTestFinished(async () => {
    await app.close();
    db.close();
  });
  function reminder(title: string, reminderAt = "2026-09-07T00:50:00Z") {
    const task = engine.createTask({ title, reminderAt }).task;
    const entry = engine.listReminders({ taskId: task.id })[0]!;
    return { task, entry };
  }
  return {
    engine, clock, reminder,
    list: async () => InboxReminder.array().parse((await app.inject({ url: "/v1/inbox" })).json().reminders),
    batch: (payload: object) => app.inject({ method: "POST", url: "/v1/inbox/batch", payload }),
    undo: (token: string) => app.inject({ method: "POST", url: "/v1/inbox/undo", payload: { token } }),
  };
}

function target(task: Task) {
  return { id: task.id, expectedVersion: task.version };
}

it("only surfaces current reminders on open tasks, separating retries, snoozes and ordinary future plans", async () => {
  const { engine, list, reminder } = fixture();
  const missed = reminder("missed");
  const sent = reminder("sent");
  const failed = reminder("failed");
  const retry = reminder("retry");
  const pending = reminder("due");
  const snooze = reminder("snooze");
  const completed = reminder("done");
  const moved = reminder("moved");
  reminder("future", "2026-09-07T12:00:00Z");
  engine.markReminderSubmitted(missed.entry.id, "summary", "missed");
  engine.markReminderSubmitted(sent.entry.id, "helper");
  engine.markReminderFailed(failed.entry.id, "unavailable");
  engine.markReminderFailed(retry.entry.id, "busy", { retryInMs: 1000 });
  engine.markReminderSubmitted(snooze.entry.id, "helper");
  engine.snoozeTask(snooze.task.id, { minutes: 30 });
  engine.markReminderSubmitted(completed.entry.id, "helper");
  engine.completeTask(completed.task.id);
  engine.markReminderFailed(moved.entry.id, "failure");
  engine.updateTask(moved.task.id, { reminderAt: "2026-09-08T12:00:00Z" });
  const rows = await list();
  expect(rows).toHaveLength(6);
  expect(Object.fromEntries(rows.map(row => [row.taskId, row.kind]))).toEqual({
    [missed.task.id]: "missed", [sent.task.id]: "submitted", [failed.task.id]: "failed",
    [retry.task.id]: "retrying", [pending.task.id]: "pending", [snooze.task.id]: "snoozed",
  });
});

it("rolls back every task and event on stale, missing, closed or malformed targets", async () => {
  const { engine, batch, reminder } = fixture();
  const first = reminder("first").task;
  const second = reminder("second").task;
  const closed = engine.completeTask(second.id);
  const events: unknown[] = [];
  engine.onEvent(event => events.push(event));
  for (const [other, status] of [[target(second), 409], [target(closed), 409],
    [{ id: "missing", expectedVersion: 1 }, 404], [target(first), 400]] as const) {
    const result = await batch({ action: "complete", items: [target(first), other] });
    expect(result.statusCode).toBe(status);
  }
  for (const patch of [{ scheduledDate: "2026-02-30" }, { reminderAt: "2026-01-01T12:00:00Z" },
    { status: "cancelled" }, { title: "changed" }, {}, { scheduledDate: "2026-09-08", scheduledAt: first.reminderAt }]) {
    expect((await batch({ action: "update", items: [{ ...target(first), patch }] })).statusCode).toBe(400);
  }
  expect(events).toEqual([]);
  expect(engine.getTask(first.id)).toEqual(first);
});

it("restores individual project, priority, plan and deadline fields exactly once", async () => {
  const { engine, batch, undo } = fixture();
  const first = engine.createTask({ title: "first", project: "A", scheduledAt: "2026-09-07T09:00:00Z" }).task;
  const second = engine.createTask({ title: "second", priority: "low", dueDate: "2026-09-09" }).task;
  const patch = { project: "B", priority: "high", scheduledDate: "2026-09-08", dueAt: "2026-09-10T15:00:00Z" };
  const result = await batch({ action: "update", items: [first, second].map(task => ({ ...target(task), patch })) });
  expect(result.statusCode).toBe(200);
  expect(result.json().count).toBe(2);
  expect(engine.getTask(first.id)).toMatchObject({ scheduledAt: null, scheduledDate: "2026-09-08", project: "B" });
  expect((await undo(result.json().undoToken)).statusCode).toBe(200);
  for (const task of [first, second]) expect(engine.getTask(task.id)).toEqual({ ...task, version: task.version + 2 });
  expect((await undo(result.json().undoToken)).statusCode).toBe(409);
});

it("does not undo over another edit or replace the undo record on a failed batch", async () => {
  const { engine, batch, undo, reminder } = fixture();
  const tasks = [reminder("first").task, reminder("second").task];
  const result = await batch({ action: "complete", items: tasks.map(target) });
  expect((await batch({ action: "complete", items: tasks.map(target) })).statusCode).toBe(409);
  engine.updateTask(tasks[1]!.id, { title: "external edit" });
  const conflict = await undo(result.json().undoToken);
  expect(conflict.json().error.code).toBe("VERSION_CONFLICT");
  expect(engine.getTask(tasks[0]!.id).status).toBe("done");
  expect(engine.getTask(tasks[1]!.id).title).toBe("external edit");
});

it("snoozes from now, restores handled history without redelivery and drops expired pending reminders", async () => {
  const { engine, batch, undo, list, reminder, clock } = fixture();
  const sent = reminder("sent");
  engine.markReminderSubmitted(sent.entry.id, "helper");
  const due = reminder("due", "2026-09-07T01:05:00Z");
  const result = await batch({ action: "snooze", items: [target(sent.task), target(due.task)], minutes: 30 });
  expect((await list()).map(row => row.kind)).toEqual(["snoozed", "snoozed"]);
  expect(engine.getTask(sent.task.id).reminderAt).toBe("2026-09-07T01:30:00.000Z");
  clock.advance(6 * 60_000);
  expect((await undo(result.json().undoToken)).json()).toEqual({ count: 2, expiredReminders: 1 });
  expect(engine.listReminders({ status: "pending" })).toHaveLength(0);
  expect((await list()).map(row => row.kind)).toEqual(["submitted"]);
  expect(engine.getTask(due.task.id).reminderAt).toBeNull();
});

it("snoozes mixed zones to one instant without moving plans or deadlines and supports undo", async () => {
  const { engine, batch, undo, list } = fixture();
  const tasks = ["Asia/Tokyo", "America/New_York"].map(timezone => engine.createTask({
    title: timezone, timezone, scheduledAt: "2026-09-08T08:00:00Z", dueDate: "2026-09-10", reminderAt: "2026-09-07T01:20:00Z",
  }).task);
  const result = await batch({ action: "snooze", items: tasks.map(target), until: "2026-09-08T10:15:00+08:00" });
  expect(result.statusCode).toBe(200);
  expect((await list()).map(row => row.kind)).toEqual(["snoozed", "snoozed"]);
  for (const task of tasks) expect(engine.getTask(task.id)).toMatchObject({
    reminderAt: "2026-09-08T02:15:00.000Z", timezone: task.timezone, scheduledAt: task.scheduledAt, dueDate: task.dueDate,
  });
  expect((await undo(result.json().undoToken)).json()).toEqual({ count: 2, expiredReminders: 0 });
  for (const task of tasks) expect(engine.getTask(task.id).reminderAt).toBe(task.reminderAt);
});

it("rejects ambiguous, missing, invalid and past snoozes and rolls back a stale batch", async () => {
  const { engine, batch, reminder } = fixture();
  const first = reminder("first").task;
  const second = reminder("second").task;
  const input = { action: "snooze", items: [target(first), target(second)] };
  const until = "2026-09-07T02:00:00Z";
  for (const fields of [{}, { minutes: 1, until }, { minutes: 0 }, { until: "2026-09-07T10:00" },
    { until: "2026-09-31T05:00:00Z" }, { until: "2026-09-07T01:00:00Z" }, { until: "2026-09-06T23:00:00Z" }]) {
    expect((await batch({ ...input, ...fields })).statusCode).toBe(400);
  }
  engine.updateTask(second.id, { title: "changed" });
  expect((await batch({ ...input, until })).statusCode).toBe(409);
  expect(engine.getTask(first.id)).toEqual(first);
});

it("does not re-arm an expired reminder cancelled by an earlier completion when undoing a move", async () => {
  const { engine, batch, undo, reminder } = fixture();
  const { task } = reminder("previously completed");
  engine.completeTask(task.id);
  const open = engine.reopenTask(task.id);
  expect(open.reminderAt).toBe(task.reminderAt);
  const move = await batch({ action: "update", items: [{ ...target(open), patch: { reminderAt: null } }] });
  const restored = await undo(move.json().undoToken);
  expect(restored.json()).toEqual({ count: 1, expiredReminders: 1 });
  expect(engine.listReminders({ status: "pending" })).toHaveLength(0);
});

it("allows only the last batch to be reversed and preserves future snoozes on reopen", async () => {
  const { engine, batch, undo, list, reminder } = fixture();
  const { task } = reminder("open");
  const snooze = await batch({ action: "snooze", items: [target(task)], minutes: 10 });
  const done = await batch({ action: "complete", items: [target(engine.getTask(task.id))] });
  expect(await list()).toEqual([]);
  expect((await undo(snooze.json().undoToken)).statusCode).toBe(409);
  expect((await undo(done.json().undoToken)).statusCode).toBe(200);
  expect((await list()).map(row => row.kind)).toEqual(["snoozed"]);
});
