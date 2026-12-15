import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  CURRENT_SCHEMA_VERSION, FakeClock, TASK_METADATA, TRASH_RETENTION_MS, TaskEngine, WallClockTimer, migrations, openDatabase,
  statementCache,
} from "../src/index.js";
import { makeEngine } from "./helpers.js";

const columns = (db: Database.Database, table: string) =>
  (db.pragma(`table_info(${table})`) as { name: string; type: string }[]).map(({ name, type }) => `${name}:${type}`);

/** A database that stopped at schema 6, the last one that kept per-task metadata in `settings`. */
function schema6(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  for (const migration of migrations.filter(({ version }) => version <= 6)) {
    migration.up(db);
    db.prepare("INSERT INTO schema_migrations VALUES (?, ?, '2026-01-01')").run(migration.version, migration.name);
  }
  return db;
}

describe("schema v7 task metadata", () => {
  it("moves checklist, focus and deferral keys into tables and drops orphaned or malformed ones", () => {
    const db = schema6();
    const insertTask = db.prepare("INSERT INTO tasks (id, title, timezone, created_at, updated_at) VALUES (?, ?, 'UTC', '2026-01-01', '2026-01-01')");
    insertTask.run("t1", "kept");
    insertTask.run("t2", "only focus");
    db.prepare(`INSERT INTO trash_tasks (id, title, priority, timezone, status, version, created_at, updated_at, deleted_at)
      VALUES ('t3', 'trashed', 'none', 'UTC', 'todo', 1, '2026-01-01', '2026-01-01', '2026-01-02')`).run();
    const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    const list = { version: 3, items: [{ id: "8b0f6a4e-1d1c-4c1a-9a51-2b4bb0d9f001", title: "Step", checked: false }], subtaskIds: ["t2"] };
    put.run("checklists.task.t1", JSON.stringify(list));
    put.run("focus.spent:t1", "90000");
    put.run("planner.deferrals.t1", "2");
    put.run("focus.spent:t2", "1000");
    put.run("trash.focus.spent:t3", "5000");
    put.run("trash.checklists.task.t3", JSON.stringify({ version: 1, items: [], subtaskIds: [] }));
    put.run("checklists.task.gone", JSON.stringify(list));
    put.run("checklists.task.t2", "not json");
    put.run("language", "en");

    migrations.find(({ version }) => version === 7)!.up(db);

    expect(db.prepare("SELECT * FROM task_checklists").all()).toEqual([
      { task_id: "t1", version: 3, items: JSON.stringify(list.items), subtask_ids: '["t2"]' },
    ]);
    expect(db.prepare("SELECT * FROM task_stats ORDER BY task_id").all()).toEqual([
      { task_id: "t1", focus_spent_ms: 90_000, planner_deferrals: 2 },
      { task_id: "t2", focus_spent_ms: 1000, planner_deferrals: 0 },
    ]);
    expect(db.prepare("SELECT * FROM trash_task_stats").all()).toEqual([{ task_id: "t3", focus_spent_ms: 5000, planner_deferrals: 0 }]);
    expect(db.prepare("SELECT task_id, version FROM trash_task_checklists").all()).toEqual([{ task_id: "t3", version: 1 }]);
    expect(db.prepare("SELECT key FROM settings ORDER BY key").pluck().all()).toEqual(["language"]);
    db.close();
  });

  it("keeps every trash twin column-for-column in step with its live table", () => {
    const { db } = makeEngine();
    const pairs: [string, string, string[]][] = [
      ["tasks", "trash_tasks", ["deleted_at:"]],
      ["reminders", "trash_reminders", []],
      ["attachments", "trash_attachments", []],
      ...TASK_METADATA.map((table): [string, string, string[]] => [table, `trash_${table}`, []]),
    ];
    for (const [live, trash, extra] of pairs) {
      expect(columns(db, trash).map((column) => column.split(":")[0]), trash)
        .toEqual([...columns(db, live), ...extra].map((column) => column.split(":")[0]));
    }
    expect(CURRENT_SCHEMA_VERSION).toBe(7);
  });
});

describe("trash retention", () => {
  it("purges tasks deleted more than seven days ago with their rows, and keeps newer ones", () => {
    const { engine, clock } = makeEngine();
    const old = engine.createTask({ title: "old", reminderAt: "2026-09-08T01:00:00Z", attachments: [{ name: "a.txt", dataBase64: "aGk=" }] }).task;
    engine.db.prepare("INSERT INTO task_stats (task_id, focus_spent_ms) VALUES (?, 1000)").run(old.id);
    engine.deleteTask(old.id);
    clock.advance(TRASH_RETENTION_MS - 60_000);
    const recent = engine.createTask({ title: "recent" }).task;
    engine.deleteTask(recent.id);
    const events: string[] = [];
    engine.onEvent((event) => { if (event.type === "task.deleted") events.push(event.id!); });

    expect(engine.purgeExpiredTrash()).toBe(0);
    clock.advance(120_000);
    expect(engine.maintain()).toEqual({ idempotency: 0, trash: 1 });
    expect(events).toEqual([old.id]);
    expect(engine.listTrash().map((task) => task.id)).toEqual([recent.id]);
    for (const table of ["trash_attachments", "trash_reminders", "trash_task_stats"]) {
      expect(engine.db.prepare(`SELECT count(*) FROM ${table} WHERE task_id = ?`).pluck().get(old.id), table).toBe(0);
    }
  });

  it("runs maintenance when the scheduler starts and when the local day changes", async () => {
    const { engine, scheduler, clock } = makeEngine();
    const spy = vi.spyOn(engine, "maintain");
    scheduler.start();
    expect(spy).toHaveBeenCalledTimes(1);
    await scheduler.tick(); // let the start-up pass finish before moving the clock
    clock.advance(24 * 3_600_000);
    await scheduler.tick();
    expect(spy).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});

describe("read paths", () => {
  it("does not open a write transaction on reads once a series has generated through its end date", () => {
    const { engine } = makeEngine();
    engine.createSeries({ title: "Standup", rule: { kind: "daily" }, startDate: "2026-09-07", endDate: "2026-09-09" });
    const tx = vi.spyOn(engine, "tx");
    engine.listTasks();
    engine.todayView();
    expect(tx).not.toHaveBeenCalled();
  });

  it("reuses prepared statements but never hands out one that is still iterating", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE n (v INTEGER); INSERT INTO n VALUES (1), (2)");
    const statement = statementCache(db);
    const sql = "SELECT v FROM n ORDER BY v";
    expect(statement(sql)).toBe(statement(sql));
    const outer: number[] = [];
    for (const row of statement(sql).iterate() as Iterable<{ v: number }>) {
      outer.push(row.v);
      expect(statement(sql).all()).toEqual([{ v: 1 }, { v: 2 }]);
    }
    expect(outer).toEqual([1, 2]);
    db.close();
  });
});

describe("WallClockTimer", () => {
  it("fires soon after a sleep that moved the wall clock past the deadline", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const clock = new FakeClock("2026-09-07T00:00:00Z");
      const fire = vi.fn();
      const timer = new WallClockTimer(() => clock.now().getTime(), fire);
      timer.at(clock.now().getTime() + 3 * 3_600_000);
      vi.advanceTimersByTime(59_000);
      expect(fire).not.toHaveBeenCalled();
      clock.advance(3 * 3_600_000); // the machine slept; monotonic timers barely moved
      vi.advanceTimersByTime(1_000);
      expect(fire).toHaveBeenCalledTimes(1);
      expect(timer.pending).toBe(false);
      timer.at(Infinity);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("engine-owned rules", () => {
  it("counts planner deferrals without any HTTP module registered", () => {
    const { db } = openDatabase({ path: ":memory:" });
    const engine = new TaskEngine({ db, clock: new FakeClock("2026-09-07T01:00:00Z"), timezone: "Asia/Shanghai" });
    const { task } = engine.createTask({ title: "Plan", scheduledDate: "2026-09-07" });
    engine.updateTask(task.id, { scheduledDate: "2026-09-08" });
    engine.updateTask(task.id, { scheduledDate: "2026-09-06" });
    expect(db.prepare("SELECT planner_deferrals FROM task_stats WHERE task_id = ?").pluck().get(task.id)).toBe(1);
    db.close();
  });
});
