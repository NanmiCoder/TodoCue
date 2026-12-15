import type { FastifyInstance } from "fastify";
import { getFocusState, getReminderPolicy, isQuietTime, PlannerStore, WallClockTimer } from "@todocue/engine";
import { API_PREFIX, UpdatePlannerInput, type PlannerSnapshot } from "@todocue/shared";
import type { AppOptions } from "./app.js";

/** HTTP routes and the end-of-day notification; the schedule and deferral rules live in the engine's `PlannerStore`. */
export function registerPlanner(app: FastifyInstance, opts: AppOptions): void {
  const { engine, notifier } = opts;
  const home = opts.doctorInfo().home;
  const store = new PlannerStore(engine, home);
  const timer = new WallClockTimer(() => engine.now().getTime(), () => tick());

  function snapshot(): PlannerSnapshot {
    return { settings: store.settings, nextAt: store.nextAt, privacy: getReminderPolicy(home).privacy, deferrals: store.deferrals() };
  }

  function arm() {
    timer.at(store.nextAt ? Date.parse(store.nextAt) : Infinity);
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
    const now = engine.now();
    try {
      if (store.tick(now)) void notify(now).catch(() => opts.logger?.warn("Could not deliver planner reminder"));
    } catch {
      opts.logger?.warn("Could not persist planner reminder schedule");
      // The stored deadline may already be past: retry later instead of refiring at once.
      timer.at(now.getTime() + 60_000);
      return;
    }
    arm();
  }

  app.get(`${API_PREFIX}/planner`, async () => snapshot());
  app.patch(`${API_PREFIX}/planner`, async request => {
    const input = UpdatePlannerInput.parse(request.body);
    store.update(input, engine.now());
    arm();
    return snapshot();
  });
  const unsubscribe = engine.onEvent(event => {
    if (event.type === "day.changed") tick();
  });
  app.addHook("onReady", async () => tick());
  app.addHook("onClose", async () => {
    unsubscribe();
    timer.cancel();
  });
}
