import { expect, it, vi } from "vitest";
import { focusClock, focusComparison, focusProgress } from "../src/Focus.js";

vi.mock("../src/workspace.js", () => ({ workspaceRequest: vi.fn(), saveEstimate: vi.fn() }));

it("formats short timers and long totals without dropping hours", () => {
  expect([0, 79, 1500, 3600, 86_400, 360_000].map(focusClock)).toEqual([
    "00:00", "01:19", "25:00", "01:00:00", "24:00:00", "100:00:00",
  ]);
});

it("compares actual task time with the estimate in both languages", () => {
  expect(focusComparison(60, null, "en")).toBe("No estimate");
  expect(focusComparison(60, 1, "zh-CN")).toBe("符合估时 · 1 分钟");
  expect(focusComparison(3599, 60, "en")).toBe("Est. 1h · 00:01 under");
  expect(focusComparison(3675, 60, "zh-CN")).toBe("预估 1 小时 · 超出 01:15");
});

it("uses the exact end time, clamps clock jumps and does not count time while paused", () => {
  const session = {
    id: "focus", title: "Example", taskId: "task", version: 1, autoPause: true, estimateMinutes: 45,
    durationSeconds: 900, remainingSeconds: 870, elapsedSeconds: 30, spentSeconds: 180,
    endsAt: 900_000, paused: false, pausedBy: null,
  };
  expect(focusProgress(session, 0)).toEqual({ remaining: 870, elapsed: 30, spent: 180 });
  expect(focusProgress(session, 890_999)).toEqual({ remaining: 10, elapsed: 890, spent: 1040 });
  expect(focusProgress(session, 901_000)).toEqual({ remaining: 0, elapsed: 900, spent: 1050 });
  expect(focusProgress({ ...session, endsAt: null, paused: true, pausedBy: "away" }, 901_000))
    .toEqual({ remaining: 870, elapsed: 30, spent: 180 });
});
