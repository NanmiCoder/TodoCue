import { expect, it, onTestFinished, vi } from "vitest";
import { makeEngine } from "./helpers.js";

function setup(options: Parameters<typeof makeEngine>[0] = {}) {
  const env = makeEngine(options);
  onTestFinished(() => { env.db.close(); });
  return env;
}

it("hydrates only changed open tasks and does not expose cached records to callers", () => {
  const { engine } = setup();
  const first = engine.createTask({ title: "One", scheduledDate: engine.today(), attachments: [{ name: "a.txt", dataBase64: "YQ==" }] }).task;
  const second = engine.createTask({ title: "Two" }).task;
  const loads = vi.spyOn(engine.attachments, "listMany");
  const snapshot = engine.board();
  expect(loads).toHaveBeenCalledTimes(1);
  expect(loads).toHaveBeenCalledWith(expect.arrayContaining([first.id, second.id]));
  const row = snapshot.all.find(task => task.id === first.id)!;
  expect(row).toEqual(first);
  row.title = "Mutated";
  row.attachments[0]!.name = "Mutated";
  loads.mockClear();
  expect(engine.board().all).toContainEqual(first);
  expect(loads).not.toHaveBeenCalled();
  engine.updateTask(second.id, { title: "Updated", expectedVersion: second.version });
  expect(engine.board().all).toContainEqual(expect.objectContaining({ title: "Updated" }));
  expect(loads).toHaveBeenCalledExactlyOnceWith([second.id]);
  engine.deleteTask(first.id);
  expect(engine.board().all.map(task => task.id)).toEqual([second.id]);
});

it("keeps board ordering and focus candidates consistent with the individual views", () => {
  const { engine } = setup();
  const first = engine.createTask({ title: "Today", scheduledDate: engine.today() }).task;
  const other = engine.createTask({ title: "Later", scheduledDate: "2026-09-08" }).task;
  engine.createTask({ title: "Deadline", dueDate: "2026-09-09" });
  engine.createTask({ title: "Overdue", dueAt: "2026-09-06T01:00:00Z" });
  engine.board();
  engine.moveTask(other.id, {
    view: "all", sourceGroup: "", targetGroup: "", beforeId: first.id,
    expectedVersion: other.version, expectedRevision: engine.ordering().revision,
  });
  const board = engine.board();
  expect(board.all).toEqual(engine.listTasks({ view: "all" }));
  expect(board.upcoming).toEqual(engine.listTasks({ view: "upcoming", from: "2026-09-08" }));
  expect(board.today).toEqual(engine.todayView());
  expect(board.next).toEqual(engine.nextView());
});

it("never reuses data from a rolled back transaction at the same version", () => {
  const { engine, db } = setup();
  const { task } = engine.createTask({ title: "Initial" });
  engine.board();
  expect(() => db.transaction(() => {
    engine.updateTask(task.id, { title: "Transient" });
    expect(engine.board().all[0]?.title).toBe("Transient");
    throw new Error("rollback");
  })()).toThrow("rollback");
  engine.updateTask(task.id, { title: "Committed" });
  expect(engine.board().all[0]?.title).toBe("Committed");
});

it("limits completed rows to the 25-hour local day across fall-back", () => {
  const { engine, clock } = setup({ tz: "America/New_York", now: "2026-11-01T03:59:59Z" });
  const finish = (title: string) => engine.completeTask(engine.createTask({ title }).task.id);
  finish("Yesterday");
  clock.advance(1000);
  finish("Midnight");
  clock.advance(25 * 3600_000 - 1000);
  finish("Late");
  expect(engine.board().today.completed.map(task => task.title)).toEqual(["Late", "Midnight"]);
  clock.advance(1000);
  expect(engine.board().today.completed).toEqual([]);
});
