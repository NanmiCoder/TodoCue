import type { Reminder, Task } from "@todocue/shared";
import { DateTime } from "luxon";

export const snoozeUnits = { minutes: 1, hours: 60, days: 1440 };
export type SnoozeUnit = keyof typeof snoozeUnits;
export type SnoozeDraft = { amount: string; unit: SnoozeUnit } | { date: string; time: string };
type SnoozeResult = { until: string } | { error: "duration" | "invalid" | "past" };

export function snoozeZone(tasks: readonly Task[], fallback: string): string {
  const first = tasks[0]?.timezone;
  return first && tasks.every(task => task.timezone === first) ? first : fallback;
}

export function snoozeTime(draft: SnoozeDraft, zone: string, now: number): SnoozeResult {
  const current = DateTime.fromMillis(now, { zone });
  if (!current.isValid) return { error: "invalid" };
  if ("amount" in draft) {
    const minutes = Number(draft.amount) * snoozeUnits[draft.unit];
    if (!/^\d+$/.test(draft.amount) || !Number.isInteger(minutes) || minutes < 1 || minutes > 30 * 1440)
      return { error: "duration" };
    return { until: current.plus({ minutes }).toUTC().toISO()! };
  }
  const local = `${draft.date}T${draft.time}`;
  const target = DateTime.fromISO(local, { zone });
  if (!target.isValid || target.toFormat("yyyy-MM-dd'T'HH:mm") !== local || target.year < 1 || target.year > 9999)
    return { error: "invalid" };
  const next = target.getPossibleOffsets().sort((left, right) => left.toMillis() - right.toMillis())
    .find(candidate => candidate.toMillis() > now);
  if (!next) return { error: "past" };
  const utc = next.toUTC();
  return utc.year <= 9999 ? { until: utc.toISO()! } : { error: "invalid" };
}

export function snoozeLabel(until: string, zone: string): string {
  const target = DateTime.fromISO(until, { zone });
  const offset = target.getPossibleOffsets().length > 1 ? ` UTC${target.toFormat("ZZ")}` : "";
  return `${target.toFormat("yyyy-MM-dd HH:mm:ss")}${offset} · ${zone}`;
}

export function currentReminder(task: Task, reminders: readonly Reminder[]): Reminder | null {
  const matching = reminders.filter(row => row.taskId === task.id && row.fireAt === task.reminderAt);
  return matching.find(row => row.status === "pending" && task.status === "todo")
    ?? matching.filter(row => row.status !== "cancelled" && row.status !== "pending")
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    ?? (task.status !== "todo" ? matching.find(row => row.status === "cancelled") : null)
    ?? null;
}
