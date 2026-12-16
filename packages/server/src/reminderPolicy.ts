import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { API_PREFIX, InstantInput, TimeString } from "@todocue/shared";
import { nextWorkdayStart, reminderPolicyState, updateReminderPolicy } from "@todocue/engine";
import type { AppOptions } from "./app.js";

const policyChanges = z.object({
  privacy: z.boolean().optional(),
  until: InstantInput.nullable().optional(),
  minutes: z.union([z.literal(30), z.literal(60)]).optional(),
  workdays: z.object({ start: TimeString, end: TimeString }).strict().nullable().optional(),
  meetingQuiet: z.boolean().optional(),
}).strict().refine(input => Object.keys(input).length > 0 && (input.minutes === undefined || input.until === undefined),
  "Provide a policy change and at most one of minutes or until");

export function registerReminderPolicy(app: FastifyInstance, opts: AppOptions): void {
  const { engine, scheduler } = opts;
  const { home } = opts.doctorInfo();
  if (scheduler) scheduler.setReminderHome(home);
  else engine.periodic.setReminderHome(home);
  const snapshot = () => {
    const now = engine.now();
    const { policy, quietUntil, focusUntil } = reminderPolicyState(home, now);
    const quietStartsAt = policy && !quietUntil ? nextWorkdayStart(policy, now) : null;
    return { policy, quietUntil, quietStartsAt, focusUntil, timezone: engine.timezone };
  };
  const path = `${API_PREFIX}/reminder-policy`;
  app.get(path, async () => snapshot());
  app.patch(path, async request => {
    updateReminderPolicy(home, engine.now(), engine.timezone, policyChanges.parse(request.body));
    engine.emit("reminder.updated", "policy");
    return snapshot();
  });
}
