import { expect, it, onTestFinished } from "vitest";
import { FakeClock, openDatabase, TaskEngine } from "@todocue/engine";
import type { PlannerSnapshot } from "@todocue/shared";
import { dailyReport, makePlan } from "../src/planning.js";

function fixture() {
  const { db } = openDatabase({ path: ":memory:" });
  onTestFinished(() => { db.close(); });
  const clock = new FakeClock("2026-09-07T21:30:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "America/New_York" });
  const snapshot: PlannerSnapshot = {
    settings: { workEnd: "18:00", time: "17:30", enabled: false, weekdays: [1] },
    nextAt: null, privacy: false, deferrals: {},
  };
  const today = engine.today();
  const work = { estimates: {}, spentMinutes: {} };
  return { engine, today, snapshot, work };
}

it("subtracts actual focus minutes and previews only enough flexible work without mutation", () => {
  const { engine, today, snapshot } = fixture();
  const create = (title: string, estimateMinutes: number | null) =>
    engine.createTask({ title, scheduledDate: today, priority: "low", estimateMinutes }).task.id;
  const flexible = create("Draft", 60);
  create("Small", 5);
  create("Missing", null);
  const exhausted = create("Spent", 5);
  engine.createTask({ title: "Urgent", priority: "high", scheduledDate: today, estimateMinutes: 10 });
  engine.createTask({ title: "Hard date", priority: "low", dueDate: today, estimateMinutes: 10 });
  const board = engine.board();
  const plan = makePlan(board, snapshot, {
    estimates: { [flexible]: 30 }, spentMinutes: { [flexible]: 10.5, [exhausted]: 6 },
  }, 20);
  expect(plan).toMatchObject({ capacity: 30, workload: 45, unknown: 2, excess: 15, freed: 20 });
  expect(plan.suggestions.map(entry => entry.task.id)).toEqual([flexible]);
  expect(plan.remaining.find(entry => entry.task.id === exhausted)?.overEstimate).toBe(true);
  expect(engine.board()).toEqual(board);
  expect(makePlan(board, snapshot, { estimates: {}, spentMinutes: {} }, 25, Date.parse("2026-09-07T23:00Z")).capacity).toBe(0);
});

it("fits the combined budget with deadlines, priority, prior deferrals, manual order and duration", () => {
  const { engine, today, snapshot, work } = fixture();
  const create = (title: string, estimateMinutes: number) =>
    engine.createTask({ title, scheduledDate: today, priority: "medium", estimateMinutes }).task.id;
  const first = create("First", 10);
  const second = create("Second", 5);
  const delayed = create("Delayed", 10);
  snapshot.deferrals[delayed] = 2;
  const board = engine.board();
  board.ordering.groups.push({ view: "today", group: `${today}:scheduled`, taskIds: [first, second, delayed] });
  expect(makePlan(board, snapshot, work, 20).recommended.map(item => item.task.id)).toEqual([delayed, first]);
  expect(makePlan(board, snapshot, work, 5).recommended.map(item => item.task.id)).toEqual([second]);
  engine.createTask({ title: "High", priority: "high", estimateMinutes: 5 });
  engine.createTask({ title: "Deadline", dueDate: today, estimateMinutes: 5 });
  engine.createTask({ title: "Not yet", scheduledAt: "2026-09-07T22:00Z", priority: "high", estimateMinutes: 5 });
  expect(makePlan(engine.board(), snapshot, work, 15).recommended.map(item => item.task.title))
    .toEqual(["Deadline", "High", "Second"]);
});

it("reports local completions and three upcoming priorities without leaking notes or Markdown markup", () => {
  const { engine, today, snapshot, work } = fixture();
  const { task } = engine.createTask({ title: "Done\n# [link](target)", notes: "Private" });
  engine.completeTask(task.id);
  engine.createTask({ title: "Due", dueDate: "2026-09-08" });
  engine.createTask({ title: "Tomorrow", scheduledDate: "2026-09-08", priority: "high" });
  engine.createTask({ title: "Later", scheduledDate: "2026-09-09", priority: "high" });
  engine.createTask({ title: "Today", scheduledDate: today, priority: "medium" });
  engine.createTask({ title: "Optional", scheduledDate: today, priority: "low" });
  const plan = makePlan(engine.board(), snapshot, work, 30);
  expect(plan.topThree.map(entry => entry.task.title)).toEqual(["Due", "Tomorrow", "Today"]);
  const report = dailyReport(plan, "en");
  expect(report).toContain("- [x] Done \\# \\[link\\]\\(target\\)");
  expect(report).not.toMatch(/Private|Later/);
  expect(dailyReport(plan, "zh-CN")).toContain("## 明日三项 (3)");
});
