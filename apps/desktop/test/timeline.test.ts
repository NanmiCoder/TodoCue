import { describe, expect, it } from "vitest";
import type { Task } from "@todocue/shared";
import { dayLoad, durationLabel, localInstant, snap, todayTimeline } from "../src/timeline.js";

const zone = "Asia/Shanghai";
let n = 0;
function task(patch: Partial<Task> = {}): Task {
  return {
    id: `t${++n}`, title: "task", status: "todo", version: 1, timezone: zone, priority: "none",
    seriesId: null, scheduledDate: null, scheduledAt: null, dueDate: null, dueAt: null, estimateMinutes: null,
    ...patch,
  } as Task;
}
// 2026-09-07 14:00 in Shanghai.
const now = "2026-09-07T06:00:00.000Z";
const at = (hhmm: string) => new Date(`2026-09-07T${hhmm}:00+08:00`).toISOString();

describe("today timeline", () => {
  it("puts today's timed tasks on the line, everything else in the tray", () => {
    const run = task({ title: "晨跑", scheduledAt: at("07:00") });
    const review = task({ title: "评审", scheduledAt: at("16:30"), estimateMinutes: 45 });
    const call = task({ title: "回电", scheduledDate: "2026-09-07" });
    const tomorrow = task({ title: "明天", scheduledAt: "2026-09-08T01:00:00.000Z" });
    const line = todayTimeline({ open: [review, run, call, tomorrow], completed: [], today: "2026-09-07", timezone: zone, now, showEarlier: true });
    expect(line.blocks.map((b) => [b.task.title, b.start, b.end])).toEqual([["晨跑", 420, 450], ["评审", 990, 1035]]);
    expect(line.untimed.map((t) => t.title)).toEqual(["回电", "明天"]);
    expect([line.from, line.to]).toEqual([7, 22]);
    expect(line.now).toBe(14 * 60);
  });

  it("starts shortly before now and folds what ended earlier into one row", () => {
    const run = task({ title: "晨跑", scheduledAt: at("07:00") });
    const lunch = task({ title: "午饭", status: "done", scheduledAt: at("12:00") });
    const review = task({ title: "评审", scheduledAt: at("16:30") });
    const line = todayTimeline({ open: [run, review], completed: [lunch], today: "2026-09-07", timezone: zone, now });
    expect(line.from).toBe(12);
    expect(line.earlier.map((b) => b.task.title)).toEqual(["晨跑"]);
    expect(line.blocks.map((b) => b.task.title)).toEqual(["午饭", "评审"]);
    // A task still running keeps its start in view.
    const long = task({ title: "长会", scheduledAt: at("10:00"), estimateMinutes: 300 });
    expect(todayTimeline({ open: [long], completed: [], today: "2026-09-07", timezone: zone, now }).from).toBe(10);
  });

  it("splits overlapping blocks into side-by-side lanes", () => {
    const a = task({ scheduledAt: at("10:00"), estimateMinutes: 60 });
    const b = task({ scheduledAt: at("10:30"), estimateMinutes: 60 });
    const c = task({ scheduledAt: at("12:00") });
    const line = todayTimeline({ open: [a, b, c], completed: [], today: "2026-09-07", timezone: zone, now, showEarlier: true });
    expect(line.blocks.map((x) => [x.lane, x.lanes])).toEqual([[0, 2], [1, 2], [0, 1]]);
  });

  it("finds the free time from now to the end of the day around open blocks only", () => {
    const meeting = task({ scheduledAt: at("15:00"), estimateMinutes: 60 });
    const finished = task({ status: "done", scheduledAt: at("17:00"), estimateMinutes: 60 });
    const line = todayTimeline({ open: [meeting], completed: [finished], today: "2026-09-07", timezone: zone, now });
    expect(line.gaps).toEqual([{ start: 840, end: 900 }, { start: 960, end: 1320 }]);
    expect(line.blocks.find((b) => b.done)?.task).toBe(finished);
  });

  it("says whether the rest of the day's estimates fit", () => {
    const open = [task({ estimateMinutes: 120 }), task({ estimateMinutes: 90 }), task({}), task({ scheduledAt: at("13:30"), estimateMinutes: 60 })];
    const load = dayLoad(open, 14 * 60, zone, "2026-09-07");
    expect(load).toEqual({ needed: 240, available: 480, unestimated: 1, state: "fits" });
    expect(dayLoad(open, 19 * 60, zone, "2026-09-07").state).toBe("over");
    expect(dayLoad([task({ estimateMinutes: 150 })], 19 * 60 + 15, zone, "2026-09-07").state).toBe("tight");
  });

  it("snaps drops and writes local instants the runtime reads in its zone", () => {
    expect(snap(607)).toBe(600);
    expect(snap(608)).toBe(615);
    expect(localInstant("2026-09-07", 615)).toBe("2026-09-07T10:15");
    expect(localInstant("2026-09-07", 2000)).toBe("2026-09-07T23:59");
    expect(durationLabel(135, "zh-CN")).toBe("2 小时 15 分");
    expect(durationLabel(45, "en")).toBe("45 min");
  });
});
