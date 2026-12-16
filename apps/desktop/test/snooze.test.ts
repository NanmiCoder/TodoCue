import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Reminder, Task } from "@todocue/shared";
import { client } from "../src/bridge.js";
import { currentReminder, snoozeLabel, snoozeTime, snoozeZone } from "../src/snooze.js";
import { SnoozeDialog } from "../src/SnoozeDialog.js";
import { taskCommands } from "../src/taskCommands.js";

vi.mock("../src/bridge.js", () => ({ client: { snoozeTask: vi.fn() } }));

const zone = "America/New_York";
const now = Date.parse("2026-03-08T06:55:12.000Z");
const task = { id: "task", status: "todo", timezone: zone, version: 7, reminderAt: "2026-03-08T07:10:12.000Z" } as Task;

describe("custom snooze", () => {
  it("uses elapsed minutes, hours and 24-hour days through DST", () => {
    expect(snoozeTime({ amount: "15", unit: "minutes" }, zone, now)).toEqual({ until: task.reminderAt });
    expect(snoozeTime({ amount: "2", unit: "hours" }, zone, now)).toEqual({ until: "2026-03-08T08:55:12.000Z" });
    expect(snoozeTime({ amount: "30", unit: "days" }, zone, now)).toEqual({ until: "2026-04-07T06:55:12.000Z" });
    for (const amount of ["", "0", "-1", "1.5", "1e2", "31"]) {
      expect(snoozeTime({ amount, unit: "days" }, zone, now)).toEqual({ error: "duration" });
    }
  });

  it("rejects invalid, skipped, elapsed and just expired local times", () => {
    for (const [date, time] of [["2026-02-30", "12:00"], ["2026-03-08", "02:30"], ["2026-03-08", "24:00"], ["", ""]] as const) {
      expect(snoozeTime({ date, time }, zone, now)).toEqual({ error: "invalid" });
    }
    const draft = { date: "2026-03-08", time: "03:00" };
    expect(snoozeTime(draft, "Invalid/Zone", now)).toEqual({ error: "invalid" });
    expect(snoozeTime(draft, zone, now)).toEqual({ until: "2026-03-08T07:00:00.000Z" });
    expect(snoozeTime(draft, zone, Date.parse("2026-03-08T07:00Z"))).toEqual({ error: "past" });
    expect(snoozeTime(draft, "Asia/Shanghai", now)).toEqual({ error: "past" });
  });

  it("selects the first future occurrence of a repeated time and displays its offset", () => {
    const draft = { date: "2026-11-01", time: "01:30" };
    const until = "2026-11-01T06:30:00.000Z";
    expect(snoozeTime(draft, zone, now)).toEqual({ until: "2026-11-01T05:30:00.000Z" });
    expect(snoozeTime(draft, zone, Date.parse("2026-11-01T05:45Z"))).toEqual({ until });
    expect(snoozeLabel(until, zone)).toBe("2026-11-01 01:30:00 UTC-05:00 · America/New_York");
  });

  it("uses a shared task zone or the board zone for a mixed batch", () => {
    expect(snoozeZone([task, task], "UTC")).toBe(zone);
    expect(snoozeZone([task, { ...task, timezone: "Asia/Tokyo" }], "UTC")).toBe("UTC");
  });

  it("sends only the chosen time and the original task version", async () => {
    await taskCommands.snooze(task);
    await taskCommands.snooze(task, 30);
    await taskCommands.snooze(task, task.reminderAt!);
    expect(vi.mocked(client.snoozeTask).mock.calls).toEqual([
      [task.id, { minutes: 10, expectedVersion: 7 }],
      [task.id, { minutes: 30, expectedVersion: 7 }],
      [task.id, { until: task.reminderAt, expectedVersion: 7 }],
    ]);
  });

  it("does not present an earlier cancellation as the current reminder", () => {
    const pending = { taskId: task.id, fireAt: task.reminderAt, status: "pending" } as Reminder;
    const cancelled = { ...pending, status: "cancelled" } as Reminder;
    const history = [{ ...cancelled, fireAt: "2026-03-08T03:00:00.000Z" }, cancelled, { ...pending, taskId: "other" }];
    expect(currentReminder(task, history)).toBeNull();
    expect(currentReminder(task, [...history, pending])).toBe(pending);
    expect(currentReminder({ ...task, reminderAt: null }, [pending])).toBeNull();
    expect(currentReminder({ ...task, status: "done" }, history)).toBe(cancelled);
  });

  it.each(["en", "zh-CN"])("renders both choices, quick actions and zone in %s", language => {
    const html = renderToStaticMarkup(createElement(SnoozeDialog, {
      title: "Call", language, timezone: zone, disabled: false, onCancel: vi.fn(), onConfirm: vi.fn(),
    }));
    expect(html).toContain("<dialog");
    expect(html).toContain(zone);
    expect(html).toContain(language === "en" ? "Date &amp; time" : "指定日期和时间");
    expect(html).toContain(language === "en" ? "Duration" : "延后时长");
    // The quick choices follow the time of day; the first two are always there.
    for (const label of language === "en" ? ["In 10 min", "In 1 hour"] : ["10 分钟后", "1 小时后"]) expect(html).toContain(label);
  });
});

describe("snooze choices", async () => {
  const { snoozeChoices } = await import("../src/snooze.js");
  const zone = "Asia/Shanghai";
  const at = (hhmm: string) => Date.parse(`2026-09-07T${hhmm}:00+08:00`);
  it("speaks the moment: lunch in the morning, the end of the day in the afternoon, tomorrow at night", () => {
    expect(snoozeChoices(at("09:00"), zone, "zh-CN").map((c) => [c.label, c.at])).toEqual([
      ["10 分钟后", "09:10"], ["1 小时后", "10:00"], ["午饭后", "13:30"], ["下班前", "17:30"],
    ]);
    expect(snoozeChoices(at("15:00"), zone, "zh-CN").map((c) => c.label)).toEqual(["10 分钟后", "1 小时后", "下班前", "今晚"]);
    expect(snoozeChoices(at("21:00"), zone, "zh-CN").map((c) => [c.label, c.until])).toEqual([
      ["10 分钟后", "2026-09-07T13:10:00.000Z"], ["1 小时后", "2026-09-07T14:00:00.000Z"], ["明早 9 点", "2026-09-08T01:00:00.000Z"],
    ]);
  });
  it("puts the choices this person uses most first", () => {
    expect(snoozeChoices(at("09:00"), zone, "en", { morning: 5, lunch: 2 }).map((c) => c.key)).toEqual(["morning", "lunch", "10m", "1h"]);
  });
});
