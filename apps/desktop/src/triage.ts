import type { Board } from "@todocue/client";
import type { Task, UpdateTaskInput } from "@todocue/shared";
import { reschedule, shiftDate, taskOverdue } from "./dates.js";

/**
 * Sorting out what was left from earlier days, one task at a time, as pure functions: which tasks
 * count, when the morning prompt is due, and what each choice writes.
 */

export type TriageChoice = "today" | "tomorrow" | "nextWeek" | "drop";
export const TRIAGE_CHOICES: TriageChoice[] = ["today", "tomorrow", "nextWeek", "drop"];
/** The overdue group offers the card-by-card cleanup from this many tasks on. */
export const OVERDUE_CLEANUP_FROM = 5;
const TRIAGED_KEY = "todocue.triagedOn";

/** Open tasks on today's list that come from an earlier day: overdue, or planned before today. */
export function leftovers(board: Board | null): Task[] {
  return (board?.today.items ?? [])
    .filter((item) => item.reasons.includes("overdue") || item.reasons.includes("carried_over"))
    .map((item) => item.task);
}

export function overdueTasks(board: Board | null): Task[] {
  return (board?.today.items ?? []).filter((item) => item.section === "overdue").map((item) => item.task);
}

/** The morning prompt shows once a day, while there is something left over. */
export function triageDue(board: Board | null, storage: Pick<Storage, "getItem"> = localStorage): boolean {
  return !!board && leftovers(board).length > 0 && storage.getItem(TRIAGED_KEY) !== board.context.today;
}

export function markTriaged(today: string, storage: Pick<Storage, "setItem"> = localStorage) {
  storage.setItem(TRIAGED_KEY, today);
}

/** The Monday after `today` (a week from today when today is Monday). */
export function nextMonday(today: string): string {
  const weekday = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return shiftDate(today, ((8 - weekday) % 7) || 7);
}

/**
 * Move a task to `date`: its plan moves there (keeping a clock time), and a deadline that has
 * already passed becomes that day, so the task stops counting as overdue.
 */
export function moveTo(task: Task, date: string, today: string, now = Date.now()): UpdateTaskInput {
  const patch = reschedule(task, date, "plan", now);
  if (taskOverdue(task, today, now)) {
    patch.dueDate = date;
    patch.dueAt = null;
  }
  return patch;
}

export function triageTarget(choice: Exclude<TriageChoice, "drop">, today: string): string {
  return choice === "today" ? today : choice === "tomorrow" ? shiftDate(today, 1) : nextMonday(today);
}

export function triageLabel(choice: TriageChoice, language: string): string {
  const en = language === "en";
  return {
    today: en ? "Today" : "今天",
    tomorrow: en ? "Tomorrow" : "明天",
    nextWeek: en ? "Next week" : "下周",
    drop: en ? "Won't do" : "不做了",
  }[choice];
}
