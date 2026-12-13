import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const load = name => import(pathToFileURL(join(process.cwd(), "packages", name, "dist", "index.js")).href);
const { FakeClock, MemoryNotifier, openDatabase, Scheduler, TaskEngine } = await load("engine");
const { buildApp } = await load("server");
const home = mkdtempSync(join(tmpdir(), "todocue-native-reminders-"));
const databasePath = join(home, "test.sqlite");
const { db } = openDatabase({ path: databasePath });
const clock = new FakeClock(new Date().toISOString());
const engine = new TaskEngine({ db, clock, timezone: "UTC" });
const token = randomUUID();
const notifier = new MemoryNotifier();
const scheduler = new Scheduler({ engine, home, notifier });
const app = buildApp({ engine, token, scheduler, notifier,
  doctorInfo: () => ({ home, databasePath, schemaVersion: 5, baseUrl: "http://127.0.0.1" }) });
try {
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const now = clock.now().getTime();
  const scheduledDate = engine.today();
  const tasks = [0, 1, 2, 3].map(index => engine.createTask({
    title: `Edge sample ${index}`, scheduledDate, reminderAt: engine.nowIso(), priority: index === 0 ? "high" : "none",
  }).task);
  await scheduler.tick();
  assert.equal(notifier.delivered.length, 1);
  writeFileSync(join(home, "connection.json"), JSON.stringify({ baseUrl, token, pid: process.pid, startedAt: engine.nowIso() }));
  process.stdout.write(home + "\n");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Native test timed out")), 30_000);
    process.stdin.once("end", () => { clearTimeout(timeout); resolve(); });
    process.stdin.resume();
  });
  const stored = tasks.map(task => engine.getTask(task.id));
  assert.equal(stored[0].status, "done");
  assert.equal(stored.filter(task => task.status === "todo").length, 3);
  assert.ok(stored.every(task => task.version === 2 && task.scheduledDate === scheduledDate));
  assert.deepEqual(stored.slice(1).map(task => (Date.parse(task.reminderAt) - now) / 60_000)
    .sort((left, right) => left - right), [10, 17, 60]);
  assert.equal(engine.unhandledReminders().length, 0);
  assert.equal(db.pragma("quick_check", { simple: true }), "ok");
} finally {
  scheduler.stop();
  await app.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
}
