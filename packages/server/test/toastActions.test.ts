import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  FakeClock, MemoryNotifier, openDatabase, Scheduler, TaskEngine,
  type NotificationPayload, type ToastActionGrant, type ToastActionIssuer,
} from "@todocue/engine";
import { buildApp } from "../src/app.js";

class SimulatedToast extends MemoryNotifier {
  issue!: ToastActionIssuer;
  grant?: ToastActionGrant;
  bindToastActions(_home: string, issue: ToastActionIssuer) { this.issue = issue; }
  override async deliver(payload: NotificationPayload) {
    await super.deliver(payload);
    this.grant = this.issue(payload);
    return "windows-toast";
  }
}

function fixture() {
  const home = mkdtempSync(path.join(os.tmpdir(), "todocue-toast-"));
  const clock = new FakeClock("2026-09-07T01:00:00Z");
  const { db } = openDatabase({ path: ":memory:" });
  const engine = new TaskEngine({ db, clock, timezone: "Asia/Shanghai" });
  const notifier = new SimulatedToast();
  const scheduler = new Scheduler({ engine, notifier, home });
  const launch = (origin: string, sink = new SimulatedToast()) => buildApp({
    engine, notifier: sink, token: "local", doctorInfo: () => ({ home: origin, databasePath: ":memory:", schemaVersion: 4, baseUrl: "http://test" }),
  });
  const app = launch(home, notifier);
  onTestFinished(async () => {
    await app.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const post = (ticket: string, server = app) => server.inject({
    method: "POST", url: "/v1/toast-actions", headers: { authorization: "Bearer local" }, payload: { ticket },
  });
  const taskToast = async () => {
    const { task } = engine.createTask({ title: "Report", reminderAt: engine.nowIso() });
    await scheduler.tick();
    return { task, ...notifier.grant! };
  };
  const periodicToast = async () => {
    const rule = engine.periodic.create({ title: "Break", intervalMinutes: 30 });
    clock.advance(30 * 60_000);
    await engine.periodic.tick(notifier);
    clock.advance(5_000);
    await engine.periodic.tick(notifier);
    return { rule, ...notifier.grant! };
  };
  return { home, clock, db, engine, notifier, scheduler, app, launch, post, taskToast, periodicToast };
}

describe("local toast grants", () => {
  it.each(["complete", "snooze10", "snooze60"] as const)("authorizes only one %s per task toast", async (action) => {
    const { engine, post, taskToast, clock } = fixture();
    const { task, tickets } = await taskToast();
    expect(new Set(Object.values(tickets)).size).toBe(3);
    for (const ticket of Object.values(tickets)) expect(ticket).toMatch(/^[a-f0-9]{64}$/);
    clock.advance(25_000);
    expect((await post(tickets[action])).json()).toEqual({ ok: true, taskId: task.id, action });
    const updated = engine.getTask(task.id);
    expect(updated.version).toBe(task.version + 1);
    if (action === "complete") expect(updated.status).toBe("done");
    else expect(updated.reminderAt).toBe(new Date(clock.now().getTime() + (action === "snooze10" ? 10 : 60) * 60_000).toISOString());
    for (const ticket of Object.values(tickets)) expect((await post(ticket)).statusCode).toBe(409);
    expect(engine.getTask(task.id)).toEqual(updated);
  });

  it("rejects unauthenticated, forged or extended commands without consuming a valid grant", async () => {
    const { app, engine, post, taskToast } = fixture();
    const { task, tickets } = await taskToast();
    const url = "/v1/toast-actions";
    const payload = { ticket: tickets.snooze10 };
    const headers = { authorization: "Bearer local" };
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    // A token in the URL is refused by authentication itself, before the route sees the ticket.
    expect((await app.inject({ method: "POST", url: `${url}?token=local`, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": "key" }, payload })).statusCode).toBe(409);
    for (const extra of [{ action: "complete" }, { taskId: task.id }, { minutes: 30 }]) {
      expect((await app.inject({ method: "POST", url, headers, payload: { ...payload, ...extra } })).statusCode).toBe(409);
    }
    for (const value of ["", "f".repeat(64), `${tickets.complete}?action=complete`]) expect((await post(value)).statusCode).toBe(409);
    expect(engine.getTask(task.id).version).toBe(task.version);
    expect((await post(tickets.snooze10)).statusCode).toBe(200);
  });

  it("binds the hashes to home even when another server opens the same database", async () => {
    const { launch, post, taskToast, home, app, db } = fixture();
    const { tickets } = await taskToast();
    const stored = JSON.stringify(db.prepare("SELECT * FROM toast_actions").all());
    for (const value of Object.values(tickets)) expect(stored).not.toContain(value);
    await app.close();
    const other = launch(path.join(home, "other"));
    expect((await post(tickets.complete, other)).statusCode).toBe(409);
    await other.close();
    const restarted = launch(home);
    expect((await post(tickets.complete, restarted)).statusCode).toBe(200);
    await restarted.close();
  });

  it("revalidates reminder identity, version, status and lifetime", async () => {
    const { engine, clock, notifier, post, taskToast } = fixture();
    const { task, tickets } = await taskToast();
    const payload = notifier.delivered[0]!;
    for (const mismatch of [{ taskVersion: undefined }, { taskVersion: 3 }, { reminderId: "r_wrong" },
      { reminderId: undefined }, { periodicId: "p_other" }]) {
      expect(notifier.issue({ ...payload, ...mismatch })).toBeUndefined();
    }
    engine.updateTask(task.id, { title: "Edited" });
    expect((await post(tickets.complete)).statusCode).toBe(409);
    const deleted = await taskToast();
    engine.deleteTask(deleted.task.id);
    expect((await post(deleted.tickets.snooze10)).statusCode).toBe(409);
    const expired = await taskToast();
    clock.advance(4 * 3600_000);
    expect((await post(expired.tickets.complete)).statusCode).toBe(409);
    expect(engine.getTask(expired.task.id).status).toBe("todo");
  });

  it("replaces preview grants on delivery and never revokes a newer batch", async () => {
    const { engine, clock, scheduler, notifier, post } = fixture();
    engine.createTask({ title: "Soon", priority: "medium", reminderAt: "2026-09-07T01:12:00Z" });
    clock.advance(2 * 60_000);
    await scheduler.tick();
    const preview = notifier.grant!;
    clock.advance(10 * 60_000);
    await scheduler.tick();
    expect((await post(preview.tickets.complete)).statusCode).toBe(409);
    preview.revoke();
    expect((await post(notifier.grant!.tickets.complete)).statusCode).toBe(200);
  });

  it.each(["complete", "snooze10", "snooze60"] as const)("applies %s to the precise periodic occurrence", async (action) => {
    const { engine, clock, post, periodicToast } = fixture();
    const { rule, tickets } = await periodicToast();
    expect((await post(tickets[action])).json()).toEqual({ ok: true, periodicId: rule.id, action });
    const updated = engine.periodic.get(rule.id);
    if (action === "complete") expect(updated.currentOccurrence).toBeNull();
    else expect(updated.currentOccurrence).toMatchObject({ round: 2, delivery: "scheduled",
      fireAt: new Date(clock.now().getTime() + (action === "snooze10" ? 10 : 60) * 60_000).toISOString() });
    expect((await post(tickets.complete)).statusCode).toBe(409);
  });

  it.each(["round", "expiry"])("rejects a stale periodic toast by %s", async (reason) => {
    const { engine, clock, post, periodicToast, notifier } = fixture();
    const { rule, tickets } = await periodicToast();
    const payload = notifier.delivered[0]!;
    expect(notifier.issue({ ...payload, occurrenceId: "po_other" })).toBeUndefined();
    expect(notifier.issue({ ...payload, round: 2 })).toBeUndefined();
    if (reason === "round") engine.periodic.action(rule.id, { action: "snooze", minutes: 5 });
    else clock.advance(15 * 60_000);
    expect((await post(tickets.complete)).statusCode).toBe(409);
    expect(engine.periodic.get(rule.id).currentOccurrence?.result).toBe("pending");
  });
});
