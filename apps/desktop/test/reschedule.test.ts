import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@todocue/shared";
import { client } from "../src/bridge.js";
import { previewReschedule, reschedule, rescheduleUndo, rescheduleUndoPatch } from "../src/dates.js";
import { RescheduleDialog } from "../src/RescheduleDialog.js";
import { readRescheduleMode, rememberRescheduleMode } from "../src/reschedulePreference.js";
import { taskCommands } from "../src/taskCommands.js";

vi.mock("../src/bridge.js", () => ({ client: { updateTask: vi.fn() } }));

const now = Date.parse("2026-03-01T00:00:00Z");
const base = {
  id: "task", version: 3, status: "todo", title: "Call", timezone: "America/New_York",
  scheduledAt: "2026-03-07T14:30:00.123Z", scheduledDate: null,
  reminderAt: "2026-03-06T23:00:00.000Z", dueAt: "2026-03-08T20:00:00.000Z", dueDate: null,
} as Task;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("linked rescheduling", () => {
  it("moves only selected fields by local calendar days, not 24-hour intervals", () => {
    const plan = { scheduledAt: "2026-03-09T13:30:00.123Z", scheduledDate: null, timezone: base.timezone, expectedVersion: 3 };
    const reminder = { ...plan, reminderAt: "2026-03-08T22:00:00.000Z" };
    expect(reschedule(base, "2026-03-09", "plan", now)).toEqual(plan);
    expect(reschedule(base, "2026-03-09", "reminder", now)).toEqual(reminder);
    expect(reschedule(base, "2026-03-09", "all", now)).toEqual({ ...reminder, dueAt: "2026-03-10T20:00:00.000Z", dueDate: null });
    expect(previewReschedule(base, "2026-03-09", "reminder", now)).toMatchObject({ pastDeadline: true, reminderPastDeadline: true });
    expect(previewReschedule(base, "2026-03-09", "all", now)).toMatchObject({ pastDeadline: false, reminderPastDeadline: false });
  });

  it("keeps date-only values and never invents absent reminders or deadlines", () => {
    const undated = { ...base, scheduledAt: null, dueAt: null, reminderAt: null };
    expect(reschedule(undated, "2028-02-29", "all", now)).toEqual({ scheduledDate: "2028-02-29", scheduledAt: null, expectedVersion: 3 });
    expect(reschedule({ ...undated, scheduledDate: "2028-02-28", dueDate: "2028-03-01" }, "2028-02-29", "all", now))
      .toMatchObject({ scheduledDate: "2028-02-29", dueDate: "2028-03-02", dueAt: null });
    expect(reschedule({ ...undated, dueDate: "2028-02-28" }, "2028-02-29", "all", now))
      .toMatchObject({ scheduledDate: "2028-02-29", dueDate: "2028-02-29" });
    expect(reschedule({ ...undated, timezone: "Asia/Tokyo", reminderAt: "2028-02-28T20:00:00Z" }, "2028-03-01", "reminder", now))
      .toMatchObject({ scheduledDate: "2028-03-01", reminderAt: "2028-02-29T20:00:00.000Z" });
  });

  it("advances a skipped clock time and checks the resulting instants, including moved deadlines", () => {
    const task = { ...base, scheduledAt: "2026-03-07T07:30:00Z", dueAt: "2026-03-07T08:15:00Z" };
    expect(previewReschedule(task, "2026-03-08", "all", now)).toMatchObject({
      adjustedTime: true, pastDeadline: true,
      patch: { scheduledAt: "2026-03-08T07:30:00.000Z", dueAt: "2026-03-08T07:15:00.000Z" },
    });
  });

  it("uses the first occurrence of a repeated hour but preserves an unchanged second occurrence", () => {
    const task = { ...base, timezone: "America/Los_Angeles", scheduledAt: "2026-11-02T09:30:00Z" };
    expect(previewReschedule(task, "2026-11-01", "plan", now)).toMatchObject({
      adjustedTime: true, patch: { scheduledAt: "2026-11-01T08:30:00.000Z" },
    });
    const second = "2026-11-01T09:30:00Z";
    expect(reschedule({ ...task, scheduledAt: second }, "2026-11-01", "all", now))
      .toEqual({ expectedVersion: 3, scheduledAt: second, scheduledDate: null, timezone: task.timezone });
  });

  it("rejects invalid dates, skipped days and invalid zones", () => {
    expect(() => reschedule(base, "2026-02-29")).toThrow();
    expect(() => reschedule({ ...base, timezone: "Pacific/Apia" }, "2011-12-30")).toThrow();
    expect(() => reschedule({ ...base, timezone: "Invalid/Zone" }, "2026-03-01")).toThrow();
  });

  it("clears a moved reminder due now, restores future ones, and never re-arms an expired one on undo", () => {
    const current = Date.parse("2026-03-05T23:00:00Z");
    const preview = previewReschedule(base, "2026-03-06", "reminder", current);
    expect(preview).toMatchObject({ expiredReminder: true, patch: { reminderAt: null } });
    const action = rescheduleUndo(base, { ...base, ...preview.patch, version: 4 });
    expect(rescheduleUndoPatch(action, current)).toEqual({
      expectedVersion: 4, scheduledDate: null, scheduledAt: base.scheduledAt, timezone: base.timezone, reminderAt: base.reminderAt,
    });
    expect(rescheduleUndoPatch(action, Date.parse(base.reminderAt!)).reminderAt).toBeNull();
    expect(reschedule(base, "2026-03-06", "plan", current)).not.toHaveProperty("reminderAt");
  });
});

describe("reschedule commands and controls", () => {
  it("writes once, restores linked fields together and refuses stale edits and undo", async () => {
    const { makeEngine } = await import("../../../packages/engine/test/helpers.js");
    const { engine, db } = makeEngine({ now: new Date(now).toISOString(), tz: base.timezone });
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    const update = vi.mocked(client.updateTask).mockImplementation(async (id, input) => ({ task: engine.updateTask(id, input) }));
    try {
      const { task } = engine.createTask({ title: base.title, scheduledAt: base.scheduledAt, reminderAt: base.reminderAt, dueAt: base.dueAt });
      const { task: after } = await taskCommands.reschedule(task, "2026-03-09", "all");
      expect(update).toHaveBeenCalledOnce();
      expect(storage.get("todocue:reschedule-mode")).toBe("all");
      expect(engine.listReminders({ status: "pending" }).map(item => item.fireAt)).toEqual([after.reminderAt]);
      await expect(taskCommands.reschedule(task, "2026-03-10", "plan")).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      const undo = rescheduleUndo(task, after);
      const { task: restored } = await taskCommands.undoReschedule(undo);
      expect(restored).toMatchObject({ scheduledAt: task.scheduledAt, reminderAt: task.reminderAt, dueAt: task.dueAt });
      expect(engine.listReminders({ status: "pending" }).map(item => item.fireAt)).toEqual([task.reminderAt]);
      const { task: again } = await taskCommands.tomorrow(restored, "2026-03-08");
      expect(again).toMatchObject({ scheduledAt: after.scheduledAt, reminderAt: after.reminderAt, dueAt: after.dueAt });
      engine.updateTask(task.id, { title: "Changed elsewhere" });
      await expect(taskCommands.undoReschedule(rescheduleUndo(restored, again))).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(engine.getTask(task.id)).toMatchObject({ title: "Changed elsewhere", reminderAt: again.reminderAt });
    } finally { db.close(); }
  });

  it("reads external mode changes and works without writable storage", () => {
    vi.stubGlobal("localStorage", { getItem: () => "plan" });
    expect(readRescheduleMode()).toBe("plan");
    const unavailable = () => { throw new Error("Storage unavailable"); };
    vi.stubGlobal("localStorage", { getItem: unavailable, setItem: unavailable });
    rememberRescheduleMode("reminder");
    expect(readRescheduleMode()).toBe("reminder");
  });

  it("shows all three modes, a fixed drop date, and warnings across a batch", () => {
    vi.stubGlobal("localStorage", { getItem: () => "reminder" });
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const props = { tasks: [base], date: "2026-03-09", language: "en", onConfirm: vi.fn(), onCancel: vi.fn() };
    const markup = renderToStaticMarkup(createElement(RescheduleDialog, { ...props, dateLocked: true }));
    expect(markup.match(/type="radio"/g)).toHaveLength(3);
    expect(markup).not.toContain('type="date"');
    expect(markup).toContain(base.timezone);
    expect(markup).toContain("Move anyway");
    const batch = renderToStaticMarkup(createElement(RescheduleDialog, { ...props, tasks: [base, { ...base, id: "another" }], language: "zh-CN" }));
    expect(batch).toContain('type="date"');
    expect(batch).toContain("2 项任务的计划或提醒晚于截止时间");
  });
});
