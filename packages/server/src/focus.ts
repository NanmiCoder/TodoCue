import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bindFocusEngine, FocusStore, getReminderPolicy, MAX_FOCUS_MINUTES, type FocusState } from "@todocue/engine";
import { API_PREFIX, UpdateTaskInput } from "@todocue/shared";
import type { AppOptions } from "./app.js";

const prefix = `${API_PREFIX}/focus`;
const minutes = z.number().int().min(1).max(MAX_FOCUS_MINUTES);
const start = z.strictObject({
  minutes, taskId: z.string().min(1).nullable().optional(), autoPause: z.boolean().optional(),
  language: z.enum(["zh-CN", "en"]).optional(),
});
const action = z.strictObject({ id: z.string().min(1), expectedVersion: z.number().int().positive() });
const extend = action.extend({ minutes });
const away = z.strictObject({ seconds: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER / 1000) });
const estimate = z.strictObject({ minutes: UpdateTaskInput.shape.estimateMinutes.unwrap().unwrap() });

export function registerFocus(app: FastifyInstance, opts: AppOptions) {
  const { engine, notifier, logger } = opts;
  const store = new FocusStore(engine);
  let timer: NodeJS.Timeout | undefined;
  let observed: { wall: number; at: number; session: FocusState } | undefined;
  let pending: Promise<void> | undefined;
  let unbind: (() => void) | undefined;
  let closed = false;

  async function deliver(alert: NonNullable<ReturnType<FocusStore["claimAlert"]>>) {
    try {
      const taskTitle = getReminderPolicy(opts.doctorInfo().home).privacy ? undefined : alert.title;
      const english = { title: "Focus complete", body: taskTitle ?? "Time for a break." };
      const localized = alert.language === "en" ? english : { title: "专注时间到", body: taskTitle ?? "休息一下吧。" };
      await notifier.deliver({
        id: `todocue-focus-${alert.id}`, thread: "todocue.focus", taskId: alert.taskId ?? undefined,
        language: alert.language, sound: true, ...localized, english,
      });
      store.acknowledgeAlert(alert.id);
    } catch {
      logger?.warn("Could not deliver focus notification");
    }
  }

  function schedule() {
    clearTimeout(timer);
    const view = store.snapshot();
    const now = engine.now().getTime();
    const session = view.active;
    observed = session?.autoPause && !session.paused ? { session, wall: Date.now(), at: now } : undefined;
    const delay = Math.min(store.wakeAt(!pending) - now, session && !session.paused ? 15_000 : Infinity);
    if (Number.isFinite(delay)) {
      timer = setTimeout(tick, Math.max(1, delay));
      timer.unref?.();
    }
    return view;
  }

  function settle(deletedId?: string) {
    if (observed && Date.now() - observed.wall >= 180_000) {
      const gap = engine.now().getTime() - observed.at;
      if (gap >= 180_000) store.away(gap / 1000, observed.session);
    }
    store.reconcile(deletedId);
    const alert = !pending && store.claimAlert();
    if (alert) {
      pending = deliver(alert).finally(() => {
        pending = undefined;
        tick();
      });
    }
    return schedule();
  }

  function tick() {
    if (closed) return;
    try {
      settle();
    } catch {
      logger?.warn("Could not reconcile focus timer");
      clearTimeout(timer);
      timer = setTimeout(tick, 5000);
      timer.unref?.();
    }
  }

  const unsubscribe = engine.onEvent(event => {
    if (event.type === "task.deleted" && event.id) settle(event.id);
    else if (event.type === "task.updated" || event.type === "day.changed") tick();
  });
  app.addHook("onReady", async () => {
    unbind = bindFocusEngine(opts.doctorInfo().home, engine);
    tick();
  });
  app.addHook("onClose", async () => {
    closed = true;
    clearTimeout(timer);
    unsubscribe();
    unbind?.();
    await pending;
  });

  app.get(prefix, async () => settle());
  app.post(`${prefix}/start`, async request => {
    const input = start.parse(request.body);
    settle();
    store.start(input);
    return schedule();
  });
  for (const name of ["pause", "resume", "finish", "extend"] as const) {
    app.post(`${prefix}/${name}`, async request => {
      const input = (name === "extend" ? extend : action).parse(request.body);
      settle();
      store.act(name, input);
      return schedule();
    });
  }
  app.post(`${prefix}/away`, async request => {
    store.away(away.parse(request.body).seconds);
    return settle();
  });
  app.get(`${prefix}/estimates`, async () => {
    settle();
    return store.estimates();
  });
  app.put<{ Params: { id: string } }>(`${prefix}/estimates/:id`, async request => {
    const { minutes } = estimate.parse(request.body);
    const task = engine.getTask(request.params.id);
    if (task.estimateMinutes !== minutes) engine.updateTask(task.id, { estimateMinutes: minutes, expectedVersion: task.version });
    return { id: task.id, minutes };
  });
}
