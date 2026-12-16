import { z } from "zod";
import { InstantUtc, TimeString, Weekday } from "./schemas.js";

export const PlannerSettings = z.object({
  enabled: z.boolean(),
  time: TimeString,
  workEnd: TimeString,
  weekdays: z.array(Weekday).min(1).max(7).refine(days => new Set(days).size === days.length),
}).strict();
export type PlannerSettings = z.infer<typeof PlannerSettings>;

export const UpdatePlannerInput = PlannerSettings.partial().refine(input => Object.keys(input).length > 0);
export type UpdatePlannerInput = z.infer<typeof UpdatePlannerInput>;

export const PlannerSnapshot = z.object({
  settings: PlannerSettings,
  nextAt: InstantUtc.nullable(),
  privacy: z.boolean(),
  deferrals: z.record(z.string(), z.number().int().nonnegative()),
});
export type PlannerSnapshot = z.infer<typeof PlannerSnapshot>;
