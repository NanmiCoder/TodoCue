import { randomUUID } from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";
import { TodoCueError, type TaskStatus } from "@todocue/shared";
import type { SqliteDatabase } from "./db.js";
import type { TaskEngine } from "./engine.js";

const SESSION_KEY = "focus.session";
export const MAX_FOCUS_MINUTES = 1440;

interface Session {
  id: string;
  version: number;
  taskId: string | null;
  language: "zh-CN" | "en";
  autoPause: boolean;
  durationMs: number;
  elapsedMs: number;
  runningSince: number | null;
  pausedBy: "user" | "away" | null;
}

interface Finished extends Session {
  reason: "elapsed" | "finished" | "task";
  endedAt: number;
  notifyAt: number | null;
  attempts: number;
}

interface Sessions {
  active: Session | null;
  last: Finished | null;
}

interface FocusTask {
  title: string;
  status: TaskStatus;
  estimateMinutes: number | null;
  spentMs: number;
}

export interface FocusState {
  id: string;
  version: number;
  taskId: string | null;
  title: string;
  autoPause: boolean;
  paused: boolean;
  pausedBy: Session["pausedBy"];
  endsAt: number | null;
  durationSeconds: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  spentSeconds: number;
  estimateMinutes: number | null;
}

function read(db: SqliteDatabase): Sessions {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(SESSION_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as Sessions : { active: null, last: null };
}

function taskFor(db: SqliteDatabase, taskId: string | null): FocusTask | undefined {
  if (!taskId) return undefined;
  return db.prepare(`SELECT title, status, estimate_minutes AS estimateMinutes, COALESCE(focus_spent_ms, 0) AS spentMs
    FROM tasks LEFT JOIN task_stats ON task_stats.task_id = tasks.id WHERE tasks.id = ?`).get(taskId) as FocusTask | undefined;
}

/** Adds focused time to a task (or, with `trash_`, to a deleted one) in `task_stats`. */
function addSpent(db: SqliteDatabase, prefix: "" | "trash_", taskId: string, ms: number): void {
  db.prepare(`INSERT INTO ${prefix}task_stats (task_id, focus_spent_ms) VALUES (?, ?)
    ON CONFLICT(task_id) DO UPDATE SET focus_spent_ms = focus_spent_ms + excluded.focus_spent_ms`).run(taskId, Math.max(0, Math.round(ms)));
}

function deadline(session: Session): number | null {
  return session.runningSince === null ? null : session.runningSince + session.durationMs - session.elapsedMs;
}

function elapsed(session: Session, now: number): number {
  const current = session.runningSince === null ? 0 : Math.max(0, now - session.runningSince);
  return Math.min(session.durationMs, session.elapsedMs + current);
}

function describe(session: Session, task: FocusTask | undefined, elapsedMs: number, spentMs: number) {
  return {
    id: session.id, taskId: session.taskId,
    title: task?.title ?? (session.language === "en" ? "Free focus" : "自由专注"),
    durationSeconds: session.durationMs / 1000, elapsedSeconds: Math.floor(elapsedMs / 1000),
    spentSeconds: Math.floor(spentMs / 1000), estimateMinutes: task?.estimateMinutes ?? null,
  };
}

function activeState(db: SqliteDatabase, session: Session | null, now: number): FocusState | null {
  if (!session) return null;
  const elapsedMs = elapsed(session, now);
  if (elapsedMs >= session.durationMs) return null;
  const task = taskFor(db, session.taskId);
  if (session.taskId && task?.status !== "todo") return null;
  return {
    ...describe(session, task, elapsedMs, (task?.spentMs ?? 0) + elapsedMs),
    version: session.version, autoPause: session.autoPause, paused: session.runningSince === null,
    pausedBy: session.pausedBy, endsAt: deadline(session),
    remainingSeconds: Math.ceil((session.durationMs - elapsedMs) / 1000),
  };
}

const liveEngines = new Map<string, TaskEngine>();

export function bindFocusEngine(home: string, engine: TaskEngine): () => void {
  const key = path.resolve(home);
  liveEngines.set(key, engine);
  return () => {
    if (liveEngines.get(key) === engine) liveEngines.delete(key);
  };
}

export function getFocusState(home: string): FocusState | null {
  const engine = liveEngines.get(path.resolve(home));
  let disk: SqliteDatabase | undefined;
  try {
    if (engine?.db.open) return activeState(engine.db, read(engine.db).active, engine.now().getTime());
    disk = new Database(path.join(home, "todocue.sqlite"), { readonly: true, fileMustExist: true, timeout: 100 });
    return activeState(disk, read(disk).active, Date.now());
  } catch {
    return null;
  } finally {
    disk?.close();
  }
}

export class FocusStore {
  constructor(private readonly engine: TaskEngine) {}

  private update(change: (sessions: Sessions, now: number) => string | undefined): void {
    const changed = this.engine.db.transaction(() => {
      const sessions = read(this.engine.db);
      const id = change(sessions, this.engine.now().getTime());
      if (id) this.engine.setSetting(SESSION_KEY, JSON.stringify(sessions));
      return id;
    }).immediate();
    if (changed) {
      this.engine.emit("focus.updated", changed);
      this.engine.emit("reminder.updated", "focus");
    }
  }

  snapshot() {
    const { active, last } = read(this.engine.db);
    const task = last && taskFor(this.engine.db, last.taskId);
    return {
      active: activeState(this.engine.db, active, this.engine.now().getTime()),
      last: last && (!last.taskId || task) ? {
        ...describe(last, task ?? undefined, last.elapsedMs, task?.spentMs ?? last.elapsedMs),
        reason: last.reason, endedAt: last.endedAt,
      } : null,
    };
  }

  start(input: { taskId?: string | null; minutes: number; autoPause?: boolean; language?: Session["language"] }) {
    this.update((sessions, now) => {
      if (sessions.active) throw TodoCueError.invalidState("Finish the current focus session first");
      if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > MAX_FOCUS_MINUTES) {
        throw TodoCueError.validation("Invalid focus duration");
      }
      if (input.taskId != null) {
        const task = taskFor(this.engine.db, input.taskId);
        if (!task) throw TodoCueError.notFound("task", input.taskId);
        if (task.status !== "todo") throw TodoCueError.invalidState("Focus requires an open task");
      }
      sessions.active = {
        id: randomUUID(), version: 1, taskId: input.taskId ?? null, language: input.language ?? "zh-CN",
        autoPause: input.autoPause ?? true, durationMs: input.minutes * 60_000, elapsedMs: 0,
        runningSince: now, pausedBy: null,
      };
      return sessions.active.id;
    });
  }

  private finish(sessions: Sessions, session: Session, now: number, reason: Finished["reason"]) {
    const elapsedMs = elapsed(session, now);
    const task = taskFor(this.engine.db, session.taskId);
    if (task && session.taskId) addSpent(this.engine.db, "", session.taskId, elapsedMs);
    sessions.active = null;
    sessions.last = {
      ...session, runningSince: null, elapsedMs, reason, endedAt: now,
      notifyAt: reason === "elapsed" ? now : null, attempts: 0,
    };
  }

  act(action: "pause" | "resume" | "finish" | "extend", input: { id: string; expectedVersion: number; minutes?: number }) {
    this.update((sessions, now) => {
      const session = sessions.active;
      if (session?.id !== input.id || elapsed(session, now) >= session.durationMs) {
        throw TodoCueError.invalidState("This focus session has ended");
      }
      if (session.version !== input.expectedVersion) throw TodoCueError.conflict(session.id, input.expectedVersion, session.version);
      if (action === "finish") {
        this.finish(sessions, session, now, "finished");
      } else if (action === "extend") {
        const minutes = input.minutes ?? 0;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes + session.durationMs / 60_000 > MAX_FOCUS_MINUTES) {
          throw TodoCueError.validation("Invalid focus extension");
        }
        session.durationMs += minutes * 60_000;
      } else if (action === "pause") {
        if (session.runningSince === null) throw TodoCueError.invalidState("Focus is already paused");
        session.elapsedMs = elapsed(session, now);
        session.runningSince = null;
        session.pausedBy = "user";
      } else {
        if (session.runningSince !== null) throw TodoCueError.invalidState("Focus is already running");
        session.runningSince = now;
        session.pausedBy = null;
      }
      session.version++;
      return session.id;
    });
  }

  away(seconds: number, sleeping?: Pick<FocusState, "id" | "version">) {
    if (seconds < 0 || !Number.isSafeInteger(Math.round(seconds * 1000))) throw TodoCueError.validation("Invalid idle time");
    this.update(({ active }, now) => {
      if (!active?.autoPause || active.runningSince === null) return;
      if (sleeping && (active.id !== sleeping.id || active.version !== sleeping.version)) return;
      const stoppedAt = now - Math.round(seconds * 1000);
      if (!sleeping && (stoppedAt < active.runningSince - 2000 || now >= deadline(active)!)) return;
      active.elapsedMs = elapsed(active, stoppedAt);
      active.runningSince = null;
      active.pausedBy = "away";
      active.version++;
      return active.id;
    });
  }

  reconcile(deletedId?: string) {
    const { active } = read(this.engine.db);
    if (!deletedId && activeState(this.engine.db, active, this.engine.now().getTime())) return;
    if (!deletedId && !active) return;
    this.update((sessions, now) => {
      let changed: string | undefined;
      if (deletedId && sessions.last?.taskId === deletedId) {
        changed = sessions.last.id;
        sessions.last = null;
      }
      const session = sessions.active;
      if (!session) return changed;
      const task = taskFor(this.engine.db, session.taskId);
      const due = deadline(session);
      if (session.taskId && !task) {
        const trash = this.engine.db.prepare("SELECT deleted_at FROM trash_tasks WHERE id = ?").get(session.taskId) as { deleted_at: string } | undefined;
        if (trash) addSpent(this.engine.db, "trash_", session.taskId, elapsed(session, Date.parse(trash.deleted_at)));
        sessions.active = null;
      } else if (session.taskId && task?.status !== "todo") this.finish(sessions, session, now, "task");
      else if (due !== null && now >= due) this.finish(sessions, session, due, "elapsed");
      else return changed;
      return session.id;
    });
  }

  estimates() {
    const estimates: Record<string, number> = {};
    const spentMinutes: Record<string, number> = {};
    const active = read(this.engine.db).active;
    const now = this.engine.now().getTime();
    const rows = this.engine.db.prepare(`SELECT id, estimate_minutes, focus_spent_ms AS value FROM tasks
      LEFT JOIN task_stats ON task_stats.task_id = tasks.id
      WHERE estimate_minutes IS NOT NULL OR focus_spent_ms > 0 OR tasks.id = ?`);
    for (const row of rows.iterate(active?.taskId ?? null) as Iterable<{ id: string; estimate_minutes: number | null; value: number | null }>) {
      if (row.estimate_minutes !== null) estimates[row.id] = row.estimate_minutes;
      const total = Number(row.value) + (row.id === active?.taskId ? elapsed(active, now) : 0);
      if (total > 0) spentMinutes[row.id] = Math.round(total / 600) / 100;
    }
    return { estimates, spentMinutes };
  }

  wakeAt(includeAlert = true) {
    const { active, last } = read(this.engine.db);
    return Math.min((active && deadline(active)) ?? Infinity, includeAlert ? last?.notifyAt ?? Infinity : Infinity);
  }

  claimAlert() {
    const now = this.engine.now().getTime();
    if ((read(this.engine.db).last?.notifyAt ?? Infinity) > now) return;
    return this.engine.db.transaction(() => {
      const sessions = read(this.engine.db);
      const last = sessions.last;
      if (!last || last.notifyAt === null || last.notifyAt > now) return;
      const task = taskFor(this.engine.db, last.taskId);
      const stale = now - last.endedAt >= 3_600_000 || (last.taskId && !task);
      last.attempts++;
      last.notifyAt = stale || last.attempts >= 3 ? null : now + last.attempts * 60_000;
      this.engine.setSetting(SESSION_KEY, JSON.stringify(sessions));
      if (!stale) return { id: last.id, taskId: last.taskId, language: last.language, title: task?.title };
    }).immediate();
  }

  acknowledgeAlert(id: string) {
    this.engine.db.transaction(() => {
      const sessions = read(this.engine.db);
      if (sessions.last?.id !== id || sessions.last.notifyAt === null) return;
      sessions.last.notifyAt = null;
      this.engine.setSetting(SESSION_KEY, JSON.stringify(sessions));
    }).immediate();
  }
}
