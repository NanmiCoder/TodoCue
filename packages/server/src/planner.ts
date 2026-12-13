import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  addDays, getFocusState, getReminderPolicy, isQuietTime, localDateOf, localDateTimeToUtc,
  weekdayOf, type TaskEngine,
} from "@todocue/engine";
import {
  API_PREFIX, DateString, PlannerSettings, UpdatePlannerInput, type PlannerSnapshot,
} from "@todocue/shared";
import type { AppOptions } from "./app.js";
import { readJsonFile, writeSecretJson } from "./config.js";

const StoredPlanner = PlannerSettings.extend({
  lastDate: DateString.nullable(),
  nextAt: z.iso.datetime().nullable(),
});

function nextReminder(settings: PlannerSettings, now: Date, timezone: string, lastDate: string | null) {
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

function trackDeferrals(engine: TaskEngine) {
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
      INSERT INTO settings(key, value) VALUES ('planner.deferrals.' || NEW.id, '1')
        ON CONFLICT(key) DO UPDATE SET value = value + 1;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS planner_forget AFTER DELETE ON main.tasks
    BEGIN
      DELETE FROM settings WHERE key = 'planner.deferrals.' || OLD.id;
    END;
  `);
  const records = db.prepare(`
    SELECT tasks.id, CAST(settings.value AS INTEGER) AS count FROM settings
    JOIN tasks ON tasks.id = substr(settings.key, length('planner.deferrals.') + 1)
    WHERE settings.key GLOB 'planner.deferrals.*' AND tasks.status = 'todo'
  `);
  return () => Object.fromEntries((records.all() as { id: string; count: number }[]).map(row => [row.id, row.count]));
}

export function registerPlanner(app: FastifyInstance, opts: AppOptions): void {
  const { engine, notifier } = opts;
  const home = opts.doctorInfo().home;
  const file = path.join(home, "planner.json");
  const saved = StoredPlanner.safeParse(readJsonFile(file)).data;
  const deferrals = trackDeferrals(engine);
  let settings: PlannerSettings = saved ? {
    enabled: saved.enabled, time: saved.time, workEnd: saved.workEnd, weekdays: saved.weekdays,
  } : {
    enabled: false, time: "17:30", workEnd: "18:00", weekdays: [1, 2, 3, 4, 5],
  };
  let lastDate = saved?.lastDate ?? null;
  let nextAt = saved?.nextAt ?? null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function snapshot(): PlannerSnapshot {
    return { settings, nextAt, privacy: getReminderPolicy(home).privacy, deferrals: deferrals() };
  }

  function arm() {
    clearTimeout(timer);
    if (!nextAt) return;
    timer = setTimeout(tick, Math.max(0, Date.parse(nextAt) - engine.now().getTime()));
    timer.unref?.();
  }

  function commit(updated: PlannerSettings, handled: string | null, now: Date) {
    const next = nextReminder(updated, now, engine.timezone, handled);
    if (updated !== settings || next !== nextAt || handled !== lastDate) {
      writeSecretJson(file, { ...updated, lastDate: handled, nextAt: next });
    }
    settings = updated;
    lastDate = handled;
    nextAt = next;
    arm();
  }

  async function notify(now: Date) {
    if (getReminderPolicy(home).privacy || isQuietTime(home, now)) return;
    const focus = getFocusState(home);
    if (focus && !focus.paused && focus.remainingSeconds > 0) return;
    const { completed, remaining } = engine.todayView();
    await notifier.deliver({
      id: `planner-${engine.today()}`, thread: "planner", sound: false,
      title: "下班前收尾", body: `今天完成 ${completed.length} 项，剩余 ${remaining} 项。查看明日计划。`,
      english: {
        title: "Wrap up your day",
        body: `${completed.length} completed, ${remaining} remaining. Review tomorrow’s plan.`,
      },
    });
  }

  function tick() {
    if (!settings.enabled) return;
    const now = engine.now();
    const today = engine.today();
    const due = lastDate !== today && settings.weekdays.includes(weekdayOf(today)) &&
      nextAt === localDateTimeToUtc(today, settings.time, engine.timezone) && Date.parse(nextAt) <= now.getTime();
    try {
      commit(settings, due ? today : lastDate, now);
      if (due) void notify(now).catch(() => opts.logger?.warn("Could not deliver planner reminder"));
    } catch {
      opts.logger?.warn("Could not persist planner reminder schedule");
    }
  }

  app.get(`${API_PREFIX}/planner`, async () => snapshot());
  app.patch(`${API_PREFIX}/planner`, async request => {
    const input = UpdatePlannerInput.parse(request.body);
    commit({ ...settings, ...input }, lastDate, engine.now());
    return snapshot();
  });
  const unsubscribe = engine.onEvent(event => {
    if (event.type === "day.changed") tick();
  });
  app.addHook("onReady", async () => tick());
  app.addHook("onClose", async () => {
    unsubscribe();
    clearTimeout(timer);
    if (engine.db.open) engine.db.exec("DROP TRIGGER IF EXISTS temp.planner_postpone; DROP TRIGGER IF EXISTS temp.planner_forget;");
  });
}
