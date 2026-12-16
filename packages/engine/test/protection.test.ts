import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished, vi } from "vitest";
import { CURRENT_SCHEMA_VERSION, FakeClock, LocalProtection, MemoryNotifier, TaskEngine, migrations, openDatabase } from "../src/index.js";

const file = { name: "note.bin", dataBase64: Buffer.from([255, 0, 1]).toString("base64") };
const when = "2026-09-07T01:00:00.000Z";
const later = "2026-09-07T03:00:00.000Z";

/** Writes a task's checklist and stats rows the way the stores do. */
function setMeta(engine: TaskEngine, taskId: string, meta: { spent: number; deferrals: number; checklist: { version: number; subtaskIds: string[] } }) {
  engine.db.prepare(`INSERT INTO task_stats (task_id, focus_spent_ms, planner_deferrals) VALUES (?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET focus_spent_ms = excluded.focus_spent_ms, planner_deferrals = excluded.planner_deferrals`)
    .run(taskId, meta.spent, meta.deferrals);
  engine.db.prepare(`INSERT INTO task_checklists (task_id, version, items, subtask_ids) VALUES (?, ?, '[]', ?)
    ON CONFLICT(task_id) DO UPDATE SET version = excluded.version, subtask_ids = excluded.subtask_ids`)
    .run(taskId, meta.checklist.version, JSON.stringify(meta.checklist.subtaskIds));
}

function getMeta(engine: TaskEngine, taskId: string) {
  const stats = engine.db.prepare("SELECT focus_spent_ms AS spent, planner_deferrals AS deferrals FROM task_stats WHERE task_id = ?").get(taskId);
  const checklist = engine.db.prepare("SELECT version, subtask_ids FROM task_checklists WHERE task_id = ?").get(taskId) as
    { version: number; subtask_ids: string } | undefined;
  return { ...(stats as object), checklist: checklist && { version: checklist.version, subtaskIds: JSON.parse(checklist.subtask_ids) } };
}

function fixture(delivering?: () => boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-protection-"));
  const backups = path.join(dir, "backups");
  const database = path.join(dir, "todocue.sqlite");
  const { db } = openDatabase({ path: database });
  const clock = new FakeClock(when);
  const engine = new TaskEngine({ db, clock, timezone: "Asia/Shanghai" });
  const store = new LocalProtection(engine, delivering);
  onTestFinished(async () => {
    await store.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    db.close();
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith("todocue-protection-")) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, backups, database, db, clock, engine, store };
}

it("archives attachments and reminders, rejects stale actions and never replays expired reminders", () => {
  const { engine, clock } = fixture();
  const { task } = engine.createTask({ title: "Report", attachments: [file], reminderAt: later });
  const [reminder] = engine.listReminders();
  engine.deleteTask(task.id);
  expect(engine.listTrash()).toMatchObject([{ id: task.id, title: task.title, attachmentCount: 1, deletedAt: when }]);
  expect(engine.listReminders()).toEqual([]);
  expect(() => engine.restoreTask(task.id, 0)).toThrow();
  const restored = engine.restoreTask(task.id, task.version);
  expect(restored).toEqual({ ...task, version: task.version + 1 });
  expect(engine.attachments.get(task.id, task.attachments[0]!.id).data.toString("base64")).toBe(file.dataBase64);
  expect(engine.listReminders()).toEqual([reminder]);
  engine.deleteTask(task.id);
  expect(() => engine.purgeTask(task.id, task.version)).toThrow();
  clock.set(later);
  const expired = engine.restoreTask(task.id, restored.version);
  expect(expired.reminderAt).toBeNull();
  expect(engine.listReminders({ status: "pending" })).toHaveLength(0);
  engine.deleteTask(task.id);
  engine.purgeTask(task.id, expired.version);
  expect(engine.listTrash()).toHaveLength(0);
  expect(() => engine.restoreTask(task.id, expired.version)).toThrow();
  expect(engine.db.prepare("SELECT * FROM trash_attachments").get()).toBeUndefined();
});

it("keeps completed history and detaches unfinished occurrences from stopped series", () => {
  const { engine, clock } = fixture();
  const { series, tasks } = engine.createSeries({ title: "Daily", rule: { kind: "daily" }, reminderTime: "11:00" });
  const done = engine.completeTask(tasks[0]!.id);
  const future = tasks[1]!;
  engine.deleteTask(done.id);
  engine.deleteTask(future.id);
  engine.stopSeries(series.id);
  clock.set(later);
  expect(engine.restoreTask(done.id, done.version)).toMatchObject({
    status: "done", completedAt: when, reminderAt: later, seriesId: series.id,
  });
  expect(engine.restoreTask(future.id, future.version)).toMatchObject({ status: "todo", seriesId: null, occurrenceDate: null });
  expect(engine.getSeries(series.id).status).toBe("stopped");
  expect(engine.listReminders({ status: "pending" })).toMatchObject([{ taskId: future.id }]);
});

it("restores a snapshot atomically, keeps a reversible safety copy and invalidates stale writes", async () => {
  const { store, engine, clock, db } = fixture();
  const { task } = engine.createTask({ title: "Report", attachments: [file], reminderAt: later });
  const early = engine.createTask({ title: "Expired", reminderAt: "2026-09-07T01:45:00Z" }).task;
  const trashed = engine.createTask({ title: "Hidden", attachments: [file] }).task;
  engine.deleteTask(trashed.id);
  const rule = engine.periodic.create({ title: "Walk", intervalMinutes: 30 });
  clock.advance(30 * 60_000);
  await engine.periodic.tick(new MemoryNotifier());
  expect(engine.periodic.get(rule.id).currentOccurrence).toBeTruthy();
  setMeta(engine, task.id, { spent: 72_000, deferrals: 3, checklist: { version: 1, subtaskIds: [early.id] } });
  const saved = await store.backup();
  expect(saved).toMatchObject({ kind: "manual" });
  expect(store.status().backups).toEqual([saved]);
  clock.advance(30 * 60_000);
  const changed = engine.updateTask(task.id, { title: "Changed" });
  engine.purgeTask(trashed.id, trashed.version);
  setMeta(engine, task.id, { spent: 93_000, deferrals: 4, checklist: { version: 2, subtaskIds: [] } });
  engine.setSetting("language", "en");
  engine.idempotencyPut("last", "hash", 200, "old");
  const before = store.status().revision;
  const safety = await store.restore(saved.id, before);
  expect(safety.kind).toBe("safety");
  expect(store.status().revision).not.toBe(before);
  expect(engine.getTask(task.id).title).toBe("Report");
  expect(engine.getTask(task.id).version).toBeGreaterThan(changed.version);
  expect(engine.getTask(early.id).reminderAt).toBeNull();
  expect(engine.listReminders({ status: "pending" })).toMatchObject([{ taskId: task.id, fireAt: later }]);
  expect(engine.getTask(task.id).attachments).toEqual(task.attachments);
  expect(engine.listTrash()).toMatchObject([{ id: trashed.id, attachmentCount: 1 }]);
  expect(engine.periodic.get(rule.id)).toMatchObject({ currentOccurrence: null, nextFireAt: "2026-09-07T02:30:00.000Z" });
  expect(engine.periodic.history(rule.id)[0]?.result).toBe("cancelled");
  expect(engine.idempotencyGet("last")).toBeNull();
  expect(engine.getSetting("language")).toBe("en");
  expect(getMeta(engine, task.id)).toEqual({ spent: 72_000, deferrals: 3, checklist: { version: 1, subtaskIds: [early.id] } });
  expect(db.pragma("foreign_key_check")).toEqual([]);
  await store.restore(safety.id, store.status().revision);
  expect(engine.getTask(task.id).title).toBe("Changed");
  expect(engine.listTrash()).toHaveLength(0);
  expect(getMeta(engine, task.id)).toMatchObject({ spent: 93_000, deferrals: 4 });
});

it("converts the settings-key metadata of a pre-v7 backup into the task tables", async () => {
  const { store, engine, backups } = fixture();
  const { task } = engine.createTask({ title: "Report" });
  const child = engine.createTask({ title: "Child" }).task;
  const gone = engine.createTask({ title: "Gone" }).task;
  const trashed = engine.deleteTask(gone.id);
  const saved = await store.backup();
  // Rewrite the copy into the schema-6 shape: no metadata tables, data in settings keys.
  const copy = new Database(path.join(backups, saved.id));
  try {
    copy.exec(`DROP TABLE task_origins; DROP TABLE trash_task_origins; DROP TABLE activity; DROP TABLE task_checklists; DROP TABLE task_stats; DROP TABLE trash_task_checklists; DROP TABLE trash_task_stats;
      DELETE FROM schema_migrations WHERE version >= 7;`);
    const put = copy.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    put.run("checklists.task." + task.id, JSON.stringify({ version: 4, items: [{ id: "8b0f6a4e-1d1c-4c1a-9a51-2b4bb0d9f001", title: "Draft", checked: true }], subtaskIds: [child.id] }));
    put.run("focus.spent:" + task.id, "120000");
    put.run("planner.deferrals." + task.id, "2");
    put.run("trash.focus.spent:" + gone.id, "60000");
    put.run("focus.spent:missing-task", "5");
  } finally {
    copy.close();
  }
  await store.restore(saved.id, store.status().revision);
  expect(getMeta(engine, task.id)).toEqual({ spent: 120_000, deferrals: 2, checklist: { version: 4, subtaskIds: [child.id] } });
  expect(engine.db.prepare("SELECT focus_spent_ms FROM trash_task_stats WHERE task_id = ?").pluck().get(gone.id)).toBe(60_000);
  expect(engine.db.prepare("SELECT count(*) FROM task_stats").pluck().get()).toBe(1);
  expect(engine.db.prepare("SELECT count(*) FROM settings WHERE key GLOB '*focus.spent:*' OR key GLOB '*checklists.task.*'").pluck().get()).toBe(0);
  expect(engine.restoreTask(gone.id, engine.listTrash()[0]!.version)).toMatchObject({ id: gone.id });
  expect(getMeta(engine, gone.id)).toMatchObject({ spent: 60_000 });
  expect(trashed.id).toBe(gone.id);
});

it("never brings reminder delivery state back from a backup, from v8 or from an older schema", async () => {
  const { store, engine, backups } = fixture();
  const { task } = engine.createTask({ title: "Soon", priority: "high", reminderAt: later });
  const gone = engine.createTask({ title: "Gone", reminderAt: later }).task;
  engine.deleteTask(gone.id);
  const state = "previewed = 1, deferred = 1, follow_up_at = '2026-09-07T03:05:00.000Z', follow_up_round = 1, follow_up_version = 1";
  for (const table of ["reminders", "trash_reminders"]) engine.db.exec(`UPDATE ${table} SET ${state}`);
  const current = await store.backup();
  const older = await store.backup();
  // Rewrite the second copy into the schema-7 shape: no delivery columns.
  const copy = new Database(path.join(backups, older.id));
  try {
    copy.exec("DROP TABLE task_origins; DROP TABLE trash_task_origins; DROP TABLE activity; DROP INDEX reminders_follow_up_idx; DELETE FROM schema_migrations WHERE version >= 8");
    for (const table of ["reminders", "trash_reminders"]) {
      for (const column of ["previewed", "deferred", "follow_up_at", "follow_up_round", "follow_up_version"]) {
        copy.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
  } finally {
    copy.close();
  }
  const delivery = () => engine.db.prepare(`SELECT previewed, deferred, follow_up_at, follow_up_round, follow_up_version FROM reminders
    UNION ALL SELECT previewed, deferred, follow_up_at, follow_up_round, follow_up_version FROM trash_reminders`).all();
  const initial = { previewed: 0, deferred: 0, follow_up_at: null, follow_up_round: 0, follow_up_version: null };
  for (const saved of [current, older]) {
    await store.restore(saved.id, store.status().revision);
    expect(delivery(), saved.id).toEqual([initial, initial]);
    expect(engine.listReminders({ taskId: task.id })).toMatchObject([{ status: "pending", fireAt: later }]);
    for (const table of ["reminders", "trash_reminders"]) engine.db.exec(`UPDATE ${table} SET ${state}`);
  }
});

it("refuses stale confirmations, overlapping jobs, scheduler activity and changes during safety backup", async () => {
  let busy = false;
  const { store, engine, database } = fixture(() => busy);
  const saved = await store.backup();
  const before = store.status().revision;
  const task = engine.createTask({ title: "Keep me" }).task;
  await expect(store.restore(saved.id, before)).rejects.toMatchObject({ code: "INVALID_STATE" });
  busy = true;
  await expect(store.restore(saved.id, store.status().revision)).rejects.toMatchObject({ code: "INVALID_STATE" });
  busy = false;
  engine.setSetting("focus.session", JSON.stringify({ active: { taskId: task.id } }));
  expect(store.status().focusActive).toBe(true);
  await expect(store.restore(saved.id, store.status().revision)).rejects.toMatchObject({ code: "INVALID_STATE" });
  engine.setSetting("focus.session", JSON.stringify({ active: null }));
  const attempt = store.restore(saved.id, store.status().revision);
  await expect(store.backup()).rejects.toMatchObject({ code: "INVALID_STATE" });
  const other = new Database(database);
  try { other.prepare("UPDATE tasks SET title = ? WHERE id = ?").run("New edit", task.id); } finally { other.close(); }
  await expect(attempt).rejects.toMatchObject({ code: "INVALID_STATE" });
  expect(engine.getTask(task.id).title).toBe("New edit");
});

it("aborts when the selected file changes while saving the safety copy", async () => {
  const { store, engine, backups } = fixture();
  const saved = await store.backup();
  const current = engine.createTask({ title: "Keep the change" }).task;
  const attempt = store.restore(saved.id, store.status().revision);
  const selected = path.join(backups, saved.id);
  fs.renameSync(selected, selected + ".saved");
  fs.copyFileSync(selected + ".saved", selected);
  await expect(attempt).rejects.toMatchObject({ code: "INVALID_STATE" });
  expect(engine.getTask(current.id)).toEqual(current);
});

it("rolls back imported tasks and settings when a checklist in a snapshot is damaged", async () => {
  const { store, engine, backups } = fixture();
  const original = engine.createTask({ title: "Original" }).task;
  setMeta(engine, original.id, { spent: 0, deferrals: 0, checklist: { version: 1, subtaskIds: [] } });
  const saved = await store.backup();
  const current = engine.updateTask(original.id, { title: "Newer" });
  setMeta(engine, original.id, { spent: 0, deferrals: 0, checklist: { version: 2, subtaskIds: [] } });
  const copy = new Database(path.join(backups, saved.id));
  try { copy.prepare("UPDATE task_checklists SET items = 'invalid' WHERE task_id = ?").run(original.id); } finally { copy.close(); }
  await expect(store.restore(saved.id, store.status().revision)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(engine.getTask(current.id)).toEqual(current);
  expect(getMeta(engine, original.id)).toMatchObject({ checklist: { version: 2 } });
});

it("rejects a missing safety copy, future schemas and corrupted files without publishing changes", async () => {
  const { store, engine, backups, db } = fixture();
  const original = engine.createTask({ title: "Original", attachments: [file] }).task;
  const saved = await store.backup();
  const current = engine.updateTask(original.id, { title: "Newest" });
  const listener = vi.fn();
  engine.onEvent(listener);
  vi.spyOn(db, "backup").mockRejectedValueOnce(new Error("Disk full"));
  await expect(store.restore(saved.id, store.status().revision)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(store.status().backups).toEqual([saved]);
  for (const sql of ["UPDATE attachments SET sha256 = 'bad'", `INSERT INTO schema_migrations VALUES (${CURRENT_SCHEMA_VERSION + 1}, 'future', '')`]) {
    const copy = new Database(path.join(backups, saved.id));
    try { copy.exec(sql); } finally { copy.close(); }
    await expect(store.restore(saved.id, store.status().revision)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(engine.getTask(original.id)).toEqual(current);
  }
  expect(listener).not.toHaveBeenCalled();
});

it("only lists owned backup names and refuses traversal, hard links and directory junctions", async () => {
  const { store, backups, dir, database } = fixture();
  const saved = await store.backup();
  const hardLink = saved.id.replace("-manual-", "-safety-");
  fs.linkSync(database, path.join(backups, hardLink));
  fs.writeFileSync(path.join(backups, "other.sqlite"), "unrelated");
  expect(store.status().backups).toEqual([saved]);
  for (const id of [hardLink, "../todocue.sqlite", "other.sqlite", path.join(backups, saved.id)]) {
    await expect(store.restore(id, store.status().revision)).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  const moved = path.join(dir, "relocated");
  fs.renameSync(backups, moved);
  fs.symlinkSync(moved, backups, "junction");
  expect(store.status().available).toBe(false);
  await expect(store.backup()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  fs.unlinkSync(backups);
});

it("reads a v1 migration backup without modifying the snapshot or restoring application settings", async () => {
  const { store, engine, backups } = fixture();
  store.status();
  const id = "todocue-2026-09-07T00-00-00-000Z-pre-v2.sqlite";
  const target = path.join(backups, id);
  const source = new Database(target);
  try {
    migrations[0]!.up(source);
    source.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES(1)");
    source.prepare("INSERT INTO tasks(id,title,timezone,created_at,updated_at,reminder_at) VALUES(?,?,?,?,?,?)").run("old", "Legacy", "UTC", when, when, later);
    source.prepare("INSERT INTO reminders(id,task_id,fire_at,created_at,updated_at) VALUES(?,?,?,?,?)").run("first", "old", later, when, when);
  } finally { source.close(); }
  const bytes = fs.readFileSync(target);
  expect(store.status().backups[0]?.kind).toBe("migration");
  await store.restore(id, store.status().revision);
  expect(engine.getTask("old")).toMatchObject({ title: "Legacy", attachments: [] });
  expect(engine.listReminders()).toMatchObject([{ id: "first", status: "pending" }]);
  expect(fs.readFileSync(target)).toEqual(bytes);
});

it("coalesces automatic snapshots, retains only seven automatic copies and stops without a timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { store, clock, engine } = fixture();
  const warn = vi.fn();
  store.start(warn);
  expect(vi.getTimerCount()).toBe(0);
  const manual = await store.backup();
  for (let day = 0; day < 8; day++) {
    engine.createTask({ title: `Day ${day}` });
    engine.createTask({ title: "Second" });
    expect(vi.getTimerCount()).toBe(1);
    const elapsed = day === 0 ? 5000 : 86_400_000;
    clock.advance(elapsed);
    await vi.advanceTimersByTimeAsync(elapsed);
    await store.stop();
    store.start(warn);
  }
  await store.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
  expect(store.status().backups).toContainEqual(manual);
  expect(store.status().backups.filter((entry) => entry.kind === "auto")).toHaveLength(7);
});
