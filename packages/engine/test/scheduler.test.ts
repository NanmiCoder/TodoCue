import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  bindFocusEngine, FocusStore, getFocusState, getReminderPolicy, isQuietTime, MemoryNotifier, nextWorkdayStart,
  openDatabase, Scheduler, systemClock, TaskEngine, updateReminderPolicy,
} from "../src/index.js";

function fixture(now = "2026-09-07T01:00:00Z") {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const { db } = openDatabase({ path: ":memory:" });
  const engine = new TaskEngine({ db, clock: systemClock, timezone: "Asia/Shanghai" });
  const notifier = new MemoryNotifier();
  const log = vi.fn();
  const scheduler = new Scheduler({ engine, notifier, log });
  onTestFinished(() => {
    scheduler.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
    db.close();
  });
  return { engine, notifier, scheduler, db, log };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const after = (ms: number) => new Date(Date.now() + ms).toISOString();

function policyFixture() {
  const context = fixture();
  const { engine, scheduler } = context;
  const home = mkdtempSync(join(tmpdir(), "todocue-reminders-"));
  const unbind = bindFocusEngine(home, engine);
  scheduler.setReminderHome(home);
  onTestFinished(() => {
    unbind();
    rmSync(join(home, "reminder-policy.json"), { force: true });
    rmdirSync(home);
  });
  const change = (patch: Parameters<typeof updateReminderPolicy>[3]) => {
    updateReminderPolicy(home, engine.now(), engine.timezone, patch);
    engine.emit("reminder.updated", "policy");
  };
  return { ...context, home, change };
}

describe("reminder policy", () => {
  it("refreshes the desktop at both quiet boundaries even without a delivery or polling", async () => {
    const { engine, scheduler, change, notifier } = policyFixture();
    change({ workdays: { start: "09:01", end: "09:03" } });
    const changes: number[] = [];
    engine.onEvent(event => {
      if (event.type === "reminder.updated" && event.id === "policy") changes.push(Date.now());
    });
    const start = Date.now();
    scheduler.start();
    await advance(0);
    expect(scheduler.nextTickAt).toBe(start + 60_000);
    const prepare = vi.spyOn(engine.db, "prepare");
    await advance(59_999);
    expect(prepare).not.toHaveBeenCalled();
    await advance(1);
    expect(changes).toEqual([start + 60_000]);
    expect(scheduler.nextTickAt).toBe(start + 180_000);
    await advance(120_000);
    expect(changes).toEqual([start + 60_000, start + 180_000]);
    expect(notifier.delivered).toHaveLength(0);
  });

  it("wakes ten minutes early, keeps the main reminder pending and deduplicates on restart", async () => {
    const { engine, scheduler, notifier } = fixture();
    const { task } = engine.createTask({ title: "important", priority: "medium", reminderAt: after(15 * 60_000) });
    const reminder = engine.listReminders()[0]!;
    scheduler.start();
    await advance(0);
    expect(scheduler.nextTickAt).toBe(Date.now() + 5 * 60_000);
    await advance(5 * 60_000);
    expect(notifier.delivered).toHaveLength(1);
    expect(notifier.delivered[0]).toMatchObject({ taskId: task.id, taskVersion: task.version, reminderId: reminder.id,
      english: { subtitle: "In 10 minutes · 09:15" } });
    expect(engine.listReminders()[0]).toMatchObject({ status: "pending", attempts: 0 });
    scheduler.stop();
    const restarted = new Scheduler({ engine, notifier });
    onTestFinished(() => restarted.stop());
    restarted.start();
    await advance(0);
    expect(restarted.nextTickAt).toBe(Date.now() + 10 * 60_000);
    await advance(20 * 60_000);
    expect(notifier.delivered).toHaveLength(2);
    expect(notifier.delivered[1]).toMatchObject({ title: task.title, subtitle: "提醒 · 09:15" });
    expect(engine.listReminders()[0]).toMatchObject({ status: "submitted", attempts: 1 });
  });

  it("limits urgent follow-ups across restarts and stops them when the task is handled", async () => {
    const { engine, scheduler, notifier } = fixture();
    const urgent = engine.createTask({ title: "urgent", priority: "high", reminderAt: after(0) }).task;
    const reminder = engine.listReminders()[0]!;
    const handled = engine.createTask({ title: "handled", priority: "high", reminderAt: after(1000) }).task;
    engine.createTask({ title: "ordinary", priority: "low", reminderAt: after(2000) });
    scheduler.start();
    await advance(2_000);
    engine.completeTask(handled.id);
    await advance(298_000);
    expect(notifier.delivered.at(-1)).toMatchObject({ taskId: urgent.id, taskVersion: urgent.version, reminderId: reminder.id,
      english: { subtitle: "Urgent follow-up · 09:00" } });
    scheduler.stop();
    const restarted = new Scheduler({ engine, notifier });
    onTestFinished(() => restarted.stop());
    restarted.start();
    await advance(30 * 60_000);
    expect(notifier.delivered.map(payload => payload.title)).toEqual(["urgent", "handled", "ordinary", "urgent", "urgent"]);
    expect(engine.listReminders({ taskId: urgent.id })[0]?.attempts).toBe(1);
  });

  it("groups simultaneous tasks into one cue and retries the group without replaying the cue", async () => {
    const { engine, scheduler, notifier } = fixture();
    const cues: unknown[] = [];
    engine.onEvent(event => { if (event.type === "reminder.fired") cues.push(event.related); });
    engine.createTask({ title: "first", reminderAt: after(1000) });
    engine.createTask({ title: "second", reminderAt: after(1000) });
    notifier.failNext = "offline";
    scheduler.start();
    await advance(1000);
    expect(notifier.delivered).toHaveLength(0);
    expect(cues).toHaveLength(1);
    await advance(30_000);
    expect(notifier.delivered).toHaveLength(1);
    expect(notifier.delivered[0]).toMatchObject({ english: { title: "2 task reminders" } });
    expect(notifier.delivered[0]?.body).toContain("first");
    expect(notifier.delivered[0]?.body).toContain("second");
    expect(cues).toHaveLength(1);
    expect(engine.listReminders({ status: "submitted" })).toHaveLength(2);
  });

  it("defers all priorities without spinning, skips habits and delivers one summary at the deadline", async () => {
    const { engine, scheduler, notifier, change, home } = policyFixture();
    change({ minutes: 30 });
    const end = Date.now() + 30 * 60_000;
    expect(getReminderPolicy(home).until).toBe(new Date(end).toISOString());
    engine.createTask({ title: "first", priority: "high", reminderAt: after(60_000) });
    engine.createTask({ title: "second", reminderAt: after(3 * 60_000) });
    const handled = engine.createTask({ title: "done", reminderAt: after(4 * 60_000) }).task;
    const habit = engine.periodic.create({ title: "walk", intervalMinutes: 20 });
    scheduler.start();
    await advance(20 * 60_000);
    engine.completeTask(handled.id);
    await advance(0);
    expect(engine.periodic.history(habit.id)[0]).toMatchObject({ result: "expired", delivery: "missed" });
    expect(scheduler.nextTickAt).toBe(end);
    const prepare = vi.spyOn(engine.db, "prepare");
    await advance(10 * 60_000 - 1);
    expect(prepare).not.toHaveBeenCalled();
    expect(notifier.delivered).toHaveLength(0);
    await advance(1);
    expect(notifier.delivered).toHaveLength(1);
    expect(notifier.delivered[0]).toMatchObject({ english: { title: "2 reminders while quiet" } });
    expect(notifier.delivered[0]?.body).not.toContain("done");
    expect(engine.listReminders({ status: "missed" })).toHaveLength(2);
  });

  it("supports custom local deadlines, ending early and next-day weekday windows", async () => {
    const { engine, home, change, scheduler, notifier } = policyFixture();
    change({ minutes: 60 });
    expect(getReminderPolicy(home).until).toBe(after(3600_000));
    change({ until: "2026-09-07T09:15", workdays: { start: "08:30", end: "09:30" } });
    expect(getReminderPolicy(home).until).toBe(after(15 * 60_000));
    expect(isQuietTime(home, engine.now())).toBe(true);
    const { task } = engine.createTask({ title: "deferred", reminderAt: after(0) });
    const reminder = engine.listReminders()[0]!;
    scheduler.start();
    await advance(0);
    expect(scheduler.nextTickAt).toBe(Date.now() + 30 * 60_000);
    scheduler.stop();
    change({ until: null });
    expect(isQuietTime(home, engine.now())).toBe(false);
    const restarted = new Scheduler({ engine, notifier, home });
    await restarted.tick(true);
    await restarted.tick();
    expect(notifier.delivered).toHaveLength(1);
    expect(notifier.delivered[0]).toMatchObject({ taskId: task.id, taskVersion: task.version, reminderId: reminder.id,
      english: { title: "1 reminder while quiet" } });
    expect(isQuietTime(home, new Date("2026-09-08T01:00:00Z"))).toBe(true);
    expect(isQuietTime(home, new Date("2026-09-12T01:00:00Z"))).toBe(false);
    expect(nextWorkdayStart(getReminderPolicy(home), new Date("2026-09-11T06:00:00Z"))).toBe("2026-09-14T00:30:00.000Z");
    change({ workdays: { start: "22:30", end: "02:00" } });
    expect(isQuietTime(home, new Date("2026-09-11T17:00:00Z"))).toBe(true);
    expect(isQuietTime(home, new Date("2026-09-11T18:00:00Z"))).toBe(false);
    expect(() => change({ until: "2026-09-07T08:59" })).toThrow();
    expect(() => change({ workdays: { start: "09:00", end: "09:00" } })).toThrow();
  });

  it("lets only urgent tasks through focus and releases pending reminders on pause", async () => {
    const { engine, scheduler, home, notifier } = policyFixture();
    const focus = new FocusStore(engine);
    focus.start({ minutes: 20 });
    engine.createTask({ title: "urgent", priority: "high", reminderAt: after(0) });
    engine.createTask({ title: "normal", reminderAt: after(0) });
    const habit = engine.periodic.create({ title: "walk", intervalMinutes: 1 });
    scheduler.start();
    await advance(60_000);
    expect(notifier.delivered.map(payload => payload.title)).toEqual(["urgent"]);
    expect(engine.periodic.history(habit.id)[0]?.delivery).toBe("missed");
    const session = getFocusState(home)!;
    focus.act("pause", { id: session.id, expectedVersion: session.version });
    await advance(2);
    expect(notifier.delivered[1]).toMatchObject({ body: "• normal" });
  });

  it("redacts both languages and suppresses detail-bearing cues without losing routing", async () => {
    const { engine, scheduler, notifier, change } = policyFixture();
    const cues: string[] = [];
    engine.onEvent(event => { if (event.type.endsWith(".fired")) cues.push(event.type); });
    change({ privacy: true });
    const { task } = engine.createTask({ title: "secret", notes: "secret note", project: "secret project", priority: "high", reminderAt: after(0) });
    engine.createTask({ title: "secret two", reminderAt: after(30_000) });
    engine.createTask({ title: "secret three", reminderAt: after(30_000) });
    const habit = engine.periodic.create({ title: "secret habit", intervalMinutes: 1 });
    scheduler.start();
    await advance(60_000);
    const current = engine.periodic.get(habit.id).currentOccurrence!;
    expect(() => engine.periodic.claim(habit.id, { occurrenceId: current.id, round: current.round, token: "token" })).toThrow();
    await advance(4 * 60_000);
    expect(notifier.delivered[0]).toMatchObject({ title: "TodoCue", taskId: task.id, taskVersion: task.version });
    expect(notifier.delivered[2]).toMatchObject({ periodicId: habit.id, occurrenceId: current.id, round: current.round });
    expect(notifier.delivered.at(-1)).toMatchObject({ taskId: task.id });
    expect(JSON.stringify(notifier.delivered)).not.toContain("secret");
    expect(cues).toEqual([]);
  });
});

describe("deadline scheduler", () => {
  it.each([false, true])("does no SQL for an idle hour (distant task: %s)", async (distant) => {
    const { engine, scheduler, db, log } = fixture();
    if (distant) engine.createTask({ title: "later", reminderAt: after(7 * 86400_000) });
    const due = vi.spyOn(engine, "dueReminders");
    const periodic = vi.spyOn(engine.periodic, "tick");
    scheduler.start();
    await advance(0);
    const prepare = vi.spyOn(db, "prepare");
    await advance(3600_000);
    expect(prepare).not.toHaveBeenCalled();
    expect(due).toHaveBeenCalledTimes(1);
    expect(periodic).toHaveBeenCalledTimes(1);
    expect(scheduler.lastTickStartedAt).toBe(Date.now() - 3600_000);
    expect(scheduler.nextTickAt).toBe(Date.parse("2026-09-07T16:00:00Z"));
    expect(log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    scheduler.stop();
    engine.createTask({ title: "stopped", reminderAt: after(10) });
    await advance(100);
    expect(vi.getTimerCount()).toBe(0);
    expect(due).toHaveBeenCalledTimes(1);
  });

  it("replans on earlier, postponed and cancelled reminders, and interleaves fresh work with retries", async () => {
    const { engine, scheduler, notifier } = fixture();
    const { task } = engine.createTask({ title: "edited", reminderAt: after(3600_000) });
    scheduler.start();
    await advance(0);
    engine.updateTask(task.id, { reminderAt: after(800) });
    await advance(0);
    expect(scheduler.nextTickAt).toBe(Date.now() + 800);
    engine.updateTask(task.id, { reminderAt: after(2500) });
    const { task: cancelled } = engine.createTask({ title: "cancelled", reminderAt: after(500) });
    await advance(0);
    expect(scheduler.nextTickAt).toBe(Date.now() + 500);
    engine.updateTask(cancelled.id, { reminderAt: null });
    await advance(2499);
    expect(notifier.delivered).toHaveLength(0);
    expect(scheduler.nextTickAt).toBe(Date.now() + 1);
    notifier.failNext = "offline";
    await advance(1);
    expect(scheduler.nextTickAt).toBe(Date.now() + 30_000);
    const { task: fresh } = engine.createTask({ title: "fresh", reminderAt: after(1234) });
    await advance(1234);
    expect(notifier.delivered.map((item) => item.id)).toEqual([fresh.id]);
    await advance(30_000 - 1234);
    expect(notifier.delivered.map((item) => item.id)).toEqual([fresh.id, task.id]);
  });

  it("picks up an already due insertion made during asynchronous delivery", async () => {
    const { engine, scheduler, notifier } = fixture();
    const { task: first } = engine.createTask({ title: "slow", reminderAt: after(250) });
    const delivery = Promise.withResolvers<string>();
    const deliver = vi.spyOn(notifier, "deliver").mockImplementationOnce(() => delivery.promise);
    scheduler.start();
    await advance(250);
    const { task: second } = engine.createTask({ title: "new", reminderAt: after(0) });
    await advance(500);
    expect(deliver).toHaveBeenCalledTimes(1);
    delivery.resolve("memory");
    await advance(1);
    expect(deliver.mock.calls.map(([payload]) => payload.id)).toEqual([first.id, second.id]);
  });

  it("says where to start: the first open checklist step and the attachments", async () => {
    const { engine, scheduler, notifier } = fixture();
    const { task } = engine.createTask({ title: "写方案", reminderAt: after(0), attachments: [{ name: "brief.txt", dataBase64: "YQ==" }] });
    engine.db.prepare("INSERT INTO task_checklists (task_id, version, items, subtask_ids) VALUES (?, 1, ?, '[]')").run(task.id, JSON.stringify([
      { id: "8b0f6a4e-1d1c-4c1a-9a51-2b4bb0d9f001", title: "列提纲", checked: true },
      { id: "8b0f6a4e-1d1c-4c1a-9a51-2b4bb0d9f002", title: "写第一节", checked: false },
    ]));
    await scheduler.tick();
    expect(notifier.delivered[0]).toMatchObject({ body: "下一步：写第一节\n附件 1 个", english: { body: "Next step: 写第一节\n1 attachment" } });
  });

  it("offers English reminder text without replacing user titles, projects or notes", async () => {
    const { engine, scheduler, notifier } = fixture();
    engine.createTask({ title: "读书", reminderAt: after(0), project: "项目一", notes: "第一行\n第二行", dueAt: after(3600_000) });
    engine.createTask({ title: "运动", reminderAt: after(-300_000), dueDate: "2026-09-07" });
    await scheduler.tick();
    expect(notifier.delivered[0]).toMatchObject({ title: "读书", subtitle: "提醒 · 09:00", body: "项目：项目一\n截止 9月7日 10:00\n第一行",
      english: { subtitle: "Reminder · 09:00", body: "Project: 项目一\nDue 2026-09-07 10:00\n第一行" } });
    expect(notifier.delivered[1]).toMatchObject({ title: "运动", english: { body: "Missed reminder (2026-09-07 08:55)\nDue 2026-09-07" } });
    for (let index = 0; index < 5; index++) engine.createTask({ title: `笔记 ${index}`, reminderAt: after(-600_000 + index * 1000) });
    await scheduler.tick();
    expect(notifier.delivered[2]).toMatchObject({ title: "错过了 5 条提醒",
      english: { title: "5 missed reminders", body: "• 笔记 0\n• 笔记 1\n• 笔记 2\n• 笔记 3\n… and 1 more" } });
  });

  it("describes fixed and after-completion rules in English only in the notification alternative", async () => {
    const { engine, scheduler, notifier } = fixture();
    const fixed = engine.periodic.create({ title: "散步", mode: "fixed", weekdays: [1, 5], intervalMinutes: 1 });
    const habit = engine.periodic.create({ title: "喝水", intervalMinutes: 1, followUpMinutes: 5 });
    scheduler.start();
    await advance(63_000);
    expect(notifier.delivered).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "散步", body: fixed.summary, english: { body: "Mon, Fri · 09:00–18:00 · Every 1 min" } }),
      expect.objectContaining({ title: "喝水", body: habit.summary,
        english: { body: "Daily · 09:00–18:00 · Every 1 min (restarts on completion; asks again after 5 min if unanswered)" } }),
    ]));
  });

  it("offers after a long planned wait, falls back at 3s and expires a notch claim at 10s", async () => {
    const { engine, scheduler, notifier, log } = fixture();
    scheduler.start();
    await advance(0);
    const fallback = engine.periodic.create({ title: "fallback", intervalMinutes: 30 });
    const notch = engine.periodic.create({ title: "notch", intervalMinutes: 30 });
    await advance(30 * 60_000);
    const occurrence = engine.periodic.get(notch.id).currentOccurrence!;
    expect(occurrence.delivery).toBe("offered");
    await advance(1000);
    engine.periodic.claim(notch.id, { occurrenceId: occurrence.id, round: occurrence.round, token: "app" });
    await advance(1999);
    expect(notifier.delivered).toHaveLength(0);
    await advance(1);
    expect(notifier.delivered.map((item) => item.periodicId)).toEqual([fallback.id]);
    await advance(7999);
    expect(engine.periodic.get(notch.id).currentOccurrence!.delivery).toBe("claimed");
    await advance(1);
    expect(engine.periodic.get(notch.id).currentOccurrence!.delivery).toBe("failed");
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("sleep/wake"));
  });

  it("defers an unanswered cue through a closed window without polling or spinning", async () => {
    const { engine, scheduler } = fixture();
    const rule = engine.periodic.create({ title: "break", mode: "after_completion", intervalMinutes: 1, followUpMinutes: 2,
      windows: [{ start: "09:00", end: "09:02" }, { start: "09:05", end: "09:10" }] });
    scheduler.start();
    await advance(63_000);
    expect(engine.periodic.get(rule.id).currentOccurrence!.delivery).toBe("submitted");
    expect(scheduler.nextTickAt).toBe(Date.parse("2026-09-07T01:05:00Z"));
    const tick = vi.spyOn(engine.periodic, "tick");
    await advance(237_001);
    expect(engine.periodic.get(rule.id).currentOccurrence).toMatchObject({ delivery: "offered", round: 2 });
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("rolls over a paused rule in its timezone before the engine's midnight", async () => {
    const { engine, scheduler } = fixture("2026-09-07T14:59:58Z");
    const rule = engine.periodic.create({ title: "Tokyo", intervalMinutes: 30, timezone: "Asia/Tokyo" });
    engine.periodic.action(rule.id, { action: "pause_today" });
    const dates: (string | null)[] = [];
    engine.onEvent((event) => { if (event.type === "day.changed") dates.push(event.id); });
    const generate = vi.spyOn(engine, "ensureSeriesInstances");
    scheduler.start();
    await advance(2000);
    expect(engine.periodic.get(rule.id).stateDate).toBe("2026-09-08");
    expect(engine.periodic.get(rule.id).nextFireAt).toBe("2026-09-08T00:30:00.000Z");
    expect(dates).toEqual([]);
    await advance(3600_000);
    expect(dates).toEqual(["2026-09-08"]);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("recognizes sleep before the next planned callback and catches up without replaying a stale habit", async () => {
    const { engine, scheduler, notifier, log } = fixture();
    const rule = engine.periodic.create({ title: "habit", intervalMinutes: 1 });
    scheduler.start();
    await advance(0);
    const { task } = engine.createTask({ title: "retry", reminderAt: after(100) });
    engine.markReminderFailed(engine.listReminders()[0]!.id, "denied");
    await advance(0);
    vi.setSystemTime(new Date(after(60_000)));
    await advance(5000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("sleep/wake"));
    expect(notifier.delivered.map((item) => item.id)).toEqual([task.id]);
    expect(engine.periodic.history(rule.id)[0]!.delivery).toBe("missed");
  });

  it("preserves a fresh offer made after a clock jump before the scheduler catches up", async () => {
    const { engine, scheduler, notifier } = fixture();
    const rule = engine.periodic.create({ title: "move", intervalMinutes: 1 });
    scheduler.start();
    await advance(0);
    vi.setSystemTime(new Date(after(60_000)));
    await engine.periodic.tick(notifier);
    const offer = engine.periodic.get(rule.id).currentOccurrence!;
    await advance(5);
    const claim = engine.periodic.claim(rule.id, { occurrenceId: offer.id, round: offer.round, token: "desktop-claim" });
    expect(claim.currentOccurrence?.delivery).toBe("claimed");
    expect(notifier.delivered).toHaveLength(0);
  });

  it("does not mistake frequent changes for sleep when they reset the clock check", async () => {
    const { engine, scheduler, log } = fixture();
    const rule = engine.periodic.create({ title: "habit", intervalMinutes: 1 });
    const { task } = engine.createTask({ title: "edited", reminderAt: after(3600_000) });
    scheduler.start();
    for (let index = 0; index < 14; index++) {
      await advance(4000);
      engine.updateTask(task.id, { reminderAt: after(3600_000) });
    }
    await advance(4000);
    expect(engine.periodic.get(rule.id).currentOccurrence?.delivery).toBe("offered");
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("sleep/wake"));
  });

  it("backs off after planning failures and resumes automatically", async () => {
    const { engine, scheduler, log } = fixture();
    const pending = vi.spyOn(engine, "nextReminderAtMs").mockImplementationOnce(() => { throw new Error("busy"); });
    scheduler.start();
    await advance(4999);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("scheduler planning failed"));
    expect(pending).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(pending).toHaveBeenCalledTimes(2);
    expect(scheduler.nextTickAt).toBe(Date.parse("2026-09-07T16:00:00Z"));
  });
});
