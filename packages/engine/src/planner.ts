import { DateString, PlannerSettings, type UpdatePlannerInput } from "@todocue/shared";
import path from "node:path";
import type { TaskEngine } from "./engine.js";
import { readJsonFile, writeSecretJson } from "./jsonFile.js";
import { addDays, localDateOf, localDateTimeToUtc, weekdayOf } from "./time.js";

/** Name of the planner settings file in the data directory; the Windows host reads `enabled` and `nextAt` from it. */
export const PLANNER_FILE = "planner.json";

const DEFAULTS: PlannerSettings = { enabled: false, time: "17:30", workEnd: "18:00", weekdays: [1, 2, 3, 4, 5] };
const UTC_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/;

/** The next local wrap-up reminder after `now`, skipping the day already handled. */
export function nextPlannerReminder(settings: PlannerSettings, now: Date, timezone: string, lastDate: string | null): string | null {
  if (!settings.enabled) return null;
  const today = localDateOf(now, timezone);
  for (let offset = 0; offset <= 7; offset++) {
    const day = addDays(today, offset);
    if (day === lastDate || !settings.weekdays.includes(weekdayOf(day))) continue;
    const at = localDateTimeToUtc(day, settings.time, timezone);
    if (Date.parse(at) > now.getTime()) return at;
  }
  return null;
}

/**
 * Counts how often an open task's planned local day moves later, into `task_stats.planner_deferrals`.
 * A TEMP trigger because it calls `planner_day`, a function only this connection defines; the
 * count follows the task to the trash and back, and goes with it when the task is purged.
 */
export function installPlannerDeferrals(engine: TaskEngine): void {
  const { db } = engine;
  db.function("planner_day", (date: string | null, at: string | null, zone: string) =>
    date ?? (at ? localDateOf(at, zone) : null));
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS planner_postpone AFTER UPDATE OF scheduled_date, scheduled_at ON main.tasks
    WHEN OLD.status = 'todo' AND NEW.status = 'todo'
      AND (NEW.scheduled_date IS NOT OLD.scheduled_date OR NEW.scheduled_at IS NOT OLD.scheduled_at)
      AND planner_day(NEW.scheduled_date, NEW.scheduled_at, NEW.timezone) >
          planner_day(OLD.scheduled_date, OLD.scheduled_at, OLD.timezone)
    BEGIN
      INSERT INTO task_stats(task_id, planner_deferrals) VALUES (NEW.id, 1)
        ON CONFLICT(task_id) DO UPDATE SET planner_deferrals = planner_deferrals + 1;
    END;
  `);
}

interface StoredPlanner extends PlannerSettings {
  lastDate: string | null;
  nextAt: string | null;
}

function parseStored(value: unknown): StoredPlanner | null {
  if (!value || typeof value !== "object") return null;
  const { lastDate = null, nextAt = null, ...rest } = value as Record<string, unknown>;
  const settings = PlannerSettings.safeParse(rest);
  if (!settings.success) return null;
  if (lastDate !== null && !DateString.safeParse(lastDate).success) return null;
  if (nextAt !== null && (typeof nextAt !== "string" || !UTC_INSTANT.test(nextAt) || Number.isNaN(Date.parse(nextAt)))) return null;
  return { ...settings.data, lastDate: lastDate as string | null, nextAt: nextAt as string | null };
}

/** The end-of-day wrap-up schedule, persisted in `planner.json`. The caller owns the timer and the notification. */
export class PlannerStore {
  private readonly file: string;
  private current: PlannerSettings;
  private lastDate: string | null;
  private next: string | null;

  constructor(private readonly engine: TaskEngine, home: string) {
    this.file = path.join(home, PLANNER_FILE);
    const saved = parseStored(readJsonFile(this.file));
    this.current = saved ? { enabled: saved.enabled, time: saved.time, workEnd: saved.workEnd, weekdays: saved.weekdays } : DEFAULTS;
    this.lastDate = saved?.lastDate ?? null;
    this.next = saved?.nextAt ?? null;
  }

  get settings(): PlannerSettings {
    return this.current;
  }

  /** When the planner next wants to run, as an ISO instant, or null when it is off. */
  get nextAt(): string | null {
    return this.next;
  }

  /** Open tasks whose plan was pushed to a later day, with how many times. */
  deferrals(): Record<string, number> {
    const rows = this.engine.statement(`SELECT task_stats.task_id AS id, planner_deferrals AS count FROM task_stats
      JOIN tasks ON tasks.id = task_stats.task_id WHERE tasks.status = 'todo' AND planner_deferrals > 0`).all() as { id: string; count: number }[];
    return Object.fromEntries(rows.map((row) => [row.id, row.count]));
  }

  update(input: UpdatePlannerInput, now: Date): void {
    this.commit({ ...this.current, ...input }, this.lastDate, now);
  }

  /**
   * Re-plans from `now`. Returns true exactly once per local day, when today's reminder time has
   * been reached; a day that was missed entirely (runtime off, machine asleep) is skipped, not replayed.
   */
  tick(now: Date): boolean {
    if (!this.current.enabled) return false;
    const today = localDateOf(now, this.engine.timezone);
    const due = this.lastDate !== today && this.current.weekdays.includes(weekdayOf(today)) &&
      this.next === localDateTimeToUtc(today, this.current.time, this.engine.timezone) && Date.parse(this.next) <= now.getTime();
    this.commit(this.current, due ? today : this.lastDate, now);
    return due;
  }

  private commit(updated: PlannerSettings, handled: string | null, now: Date): void {
    const next = nextPlannerReminder(updated, now, this.engine.timezone, handled);
    if (updated !== this.current || next !== this.next || handled !== this.lastDate) {
      writeSecretJson(this.file, { ...updated, lastDate: handled, nextAt: next });
    }
    this.current = updated;
    this.lastDate = handled;
    this.next = next;
  }
}
