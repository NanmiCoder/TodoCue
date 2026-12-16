import { describe, expect, it } from "vitest";
import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { leftovers, markTriaged, moveTo, nextMonday, triageDue, triageTarget } from "../src/triage.js";

const zone = "Asia/Shanghai";
function task(patch: Partial<Task> = {}): Task {
  return {
    id: "t", title: "task", status: "todo", version: 4, timezone: zone, priority: "none",
    seriesId: null, scheduledDate: null, scheduledAt: null, dueDate: null, dueAt: null, reminderAt: null,
    ...patch,
  } as Task;
}
function board(items: { task: Task; reasons: string[]; section: string }[]): Board {
  return { context: { today: "2026-09-09" }, today: { items } } as unknown as Board;
}
const memory = () => { const map = new Map<string, string>(); return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) }; };

describe("triage", () => {
  const carried = task({ id: "a", scheduledDate: "2026-09-07" });
  const overdue = task({ id: "b", dueDate: "2026-09-08" });
  const fresh = task({ id: "c", scheduledDate: "2026-09-09" });
  const today = board([
    { task: overdue, reasons: ["overdue"], section: "overdue" },
    { task: carried, reasons: ["carried_over"], section: "scheduled" },
    { task: fresh, reasons: ["scheduled_today"], section: "scheduled" },
  ]);

  it("offers what earlier days left, once a day", () => {
    expect(leftovers(today).map((t) => t.id)).toEqual(["b", "a"]);
    const storage = memory();
    expect(triageDue(today, storage)).toBe(true);
    markTriaged("2026-09-09", storage);
    expect(triageDue(today, storage)).toBe(false);
    expect(triageDue(board([{ task: fresh, reasons: ["scheduled_today"], section: "scheduled" }]), memory())).toBe(false);
  });

  it("moves the plan and lifts a passed deadline to the chosen day", () => {
    const now = Date.parse("2026-09-09T02:00:00Z");
    expect(moveTo(carried, "2026-09-09", "2026-09-09", now)).toMatchObject({ expectedVersion: 4, scheduledDate: "2026-09-09", scheduledAt: null });
    expect(moveTo(overdue, "2026-09-10", "2026-09-09", now)).toMatchObject({ scheduledDate: "2026-09-10", dueDate: "2026-09-10", dueAt: null });
    const timed = task({ scheduledAt: "2026-09-07T01:30:00.000Z" }); // 09:30 Shanghai
    expect(moveTo(timed, "2026-09-09", "2026-09-09", now).scheduledAt).toBe("2026-09-09T01:30:00.000Z");
  });

  it("puts next week on the coming Monday", () => {
    expect(nextMonday("2026-09-09")).toBe("2026-09-14"); // Wednesday
    expect(nextMonday("2026-09-13")).toBe("2026-09-14"); // Sunday
    expect(nextMonday("2026-09-14")).toBe("2026-09-21"); // Monday
    expect(triageTarget("tomorrow", "2026-09-09")).toBe("2026-09-10");
  });
});
