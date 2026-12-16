import type { Reminder, Task } from "@todocue/shared";
import { DateTime } from "luxon";

export const snoozeUnits = { minutes: 1, hours: 60, days: 1440 };
export type SnoozeUnit = keyof typeof snoozeUnits;
export type SnoozeDraft = { amount: string; unit: SnoozeUnit } | { date: string; time: string };
type SnoozeResult = { until: string } | { error: "duration" | "invalid" | "past" };

export interface SnoozeChoice {
  key: "10m" | "1h" | "lunch" | "endOfDay" | "evening" | "morning";
  label: string;
  /** Local clock time it lands on, shown beside the label. */
  at: string;
  until: string;
}
const CHOICE_ORDER: SnoozeChoice["key"][] = ["10m", "1h", "lunch", "endOfDay", "evening", "morning"];

/**
 * Snooze choices in words that fit the moment: after lunch before noon, before the end of the
 * working day in the afternoon, tonight, tomorrow morning. The ones this person picks most come
 * first (`counts`), the rest keep their usual order; four are offered.
 */
export function snoozeChoices(now: number, zone: string, language: string, counts: Partial<Record<SnoozeChoice["key"], number>> = {}): SnoozeChoice[] {
  const en = language === "en";
  const current = DateTime.fromMillis(now, { zone });
  const at = (hour: number, minute = 0, days = 0) => current.plus({ days }).set({ hour, minute, second: 0, millisecond: 0 });
  const minutes = current.hour * 60 + current.minute;
  const options: [SnoozeChoice["key"], string, DateTime][] = [
    ["10m", en ? "In 10 min" : "10 分钟后", current.plus({ minutes: 10 })],
    ["1h", en ? "In 1 hour" : "1 小时后", current.plus({ hours: 1 })],
  ];
  if (minutes < 11 * 60 + 30) options.push(["lunch", en ? "After lunch" : "午饭后", at(13, 30)]);
  if (minutes < 17 * 60) options.push(["endOfDay", en ? "Before leaving" : "下班前", at(17, 30)]);
  if (minutes < 19 * 60) options.push(["evening", en ? "Tonight" : "今晚", at(20)]);
  options.push(current.hour < 6
    ? ["morning", en ? "This morning" : "今早 9 点", at(9)]
    : ["morning", en ? "Tomorrow morning" : "明早 9 点", at(9, 0, 1)]);
  const rank = (key: SnoozeChoice["key"]) => CHOICE_ORDER.indexOf(key);
  return options
    .map(([key, label, time]) => ({ key, label, at: time.toFormat("HH:mm"), until: time.toUTC().toISO()! }))
    .sort((a, b) => (counts[b.key] ?? 0) - (counts[a.key] ?? 0) || rank(a.key) - rank(b.key))
    .slice(0, 4);
}

const CHOICE_KEY = "todocue.snoozeChoices";
export function snoozeHistory(storage?: Pick<Storage, "getItem">): Partial<Record<SnoozeChoice["key"], number>> {
  try { return JSON.parse((storage ?? globalThis.localStorage)?.getItem(CHOICE_KEY) ?? "{}"); } catch { return {}; }
}
export function rememberSnooze(key: SnoozeChoice["key"], storage: Pick<Storage, "getItem" | "setItem"> = localStorage) {
  const counts = snoozeHistory(storage);
  counts[key] = (counts[key] ?? 0) + 1;
  storage.setItem(CHOICE_KEY, JSON.stringify(counts));
}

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
