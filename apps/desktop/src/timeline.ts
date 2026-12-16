import { DateTime } from "luxon";
import type { Task } from "@todocue/shared";

/**
 * Today as a timeline, as pure functions: which tasks sit on the line and where, the free gaps
 * between them, and whether the rest of the day's estimated work still fits. Minutes count from
 * local midnight in the board's timezone.
 */

/** A task without an estimate still takes this much room on the line. */
export const DEFAULT_BLOCK_MINUTES = 30;
/** The working day ends here unless a task runs later. */
export const DAY_END_MINUTES = 22 * 60;
/** Drops snap to this many minutes. */
export const SNAP_MINUTES = 15;

export interface TimelineBlock {
  task: Task;
  start: number;
  end: number;
  /** Side-by-side column when blocks overlap, and how many columns its overlap group has. */
  lane: number;
  lanes: number;
  done: boolean;
}

export interface TimelineGap {
  start: number;
  end: number;
}

export interface TodayTimeline {
  /** First and last hour shown (whole hours). */
  from: number;
  to: number;
  blocks: TimelineBlock[];
  /** Open tasks for today without a clock time today: overdue, due today, date-only plans. */
  untimed: Task[];
  /** Free time of at least `minGap` minutes from now on. */
  gaps: TimelineGap[];
  now: number;
  /** Blocks that ended before `from` (shown as one summary row until expanded). */
  earlier: TimelineBlock[];
}

export function minutesOf(instant: string, timezone: string): number {
  const time = DateTime.fromISO(instant, { zone: timezone });
  return time.hour * 60 + time.minute;
}

export function localDate(instant: string, timezone: string): string {
  return DateTime.fromISO(instant, { zone: timezone }).toISODate()!;
}

/** "YYYY-MM-DDTHH:mm" for a minute of `day`, which the runtime reads in the request timezone. */
export function localInstant(day: string, minutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  const hours = String(Math.floor(clamped / 60)).padStart(2, "0");
  return `${day}T${hours}:${String(clamped % 60).padStart(2, "0")}`;
}

export function snap(minutes: number, step = SNAP_MINUTES): number {
  return Math.round(minutes / step) * step;
}

function lanes(blocks: TimelineBlock[]): TimelineBlock[] {
  const sorted = [...blocks].sort((a, b) => a.start - b.start || b.end - a.end);
  let group: TimelineBlock[] = [];
  let groupEnd = -1;
  const ends: number[] = [];
  const close = () => {
    const count = Math.max(1, ...group.map((block) => block.lane + 1));
    for (const block of group) block.lanes = count;
    group = [];
    ends.length = 0;
  };
  for (const block of sorted) {
    if (block.start >= groupEnd) close();
    let lane = ends.findIndex((end) => end <= block.start);
    if (lane < 0) lane = ends.length;
    ends[lane] = block.end;
    block.lane = lane;
    group.push(block);
    groupEnd = Math.max(groupEnd, block.end);
  }
  close();
  return sorted;
}

export function todayTimeline(input: {
  open: Task[];
  completed: Task[];
  today: string;
  timezone: string;
  now: string;
  minGap?: number;
  /** Start the line at the first task of the day instead of shortly before now. */
  showEarlier?: boolean;
}): TodayTimeline {
  const { today, timezone } = input;
  const timedToday = (task: Task) => !!task.scheduledAt && localDate(task.scheduledAt, timezone) === today;
  const block = (task: Task, done: boolean): TimelineBlock => {
    const start = minutesOf(task.scheduledAt!, timezone);
    return { task, start, end: Math.min(24 * 60, start + (task.estimateMinutes || DEFAULT_BLOCK_MINUTES)), lane: 0, lanes: 1, done };
  };
  const blocks = lanes([
    ...input.open.filter(timedToday).map((task) => block(task, false)),
    ...input.completed.filter(timedToday).map((task) => block(task, true)),
  ]);
  const untimed = input.open.filter((task) => !timedToday(task));
  const now = minutesOf(input.now, timezone);
  const first = Math.min(8 * 60, now, ...blocks.map((b) => b.start));
  const last = Math.max(DAY_END_MINUTES, now + 30, ...blocks.map((b) => b.end));
  // The rest of the day matters most: begin an hour and a half before now, but never after an
  // open task that is still running or ahead.
  const ahead = blocks.filter((b) => !b.done && b.end > now).map((b) => b.start);
  const focus = Math.min(Math.max(first, now - 90), ...ahead);
  const from = Math.floor((input.showEarlier ? first : focus) / 60);
  const earlier = blocks.filter((b) => b.end <= from * 60);
  const to = Math.min(24, Math.ceil(last / 60));
  const gaps: TimelineGap[] = [];
  const minGap = input.minGap ?? 30;
  let cursor = now;
  for (const b of [...blocks].filter((b) => !b.done).sort((a, c) => a.start - c.start)) {
    if (b.start - cursor >= minGap) gaps.push({ start: cursor, end: b.start });
    cursor = Math.max(cursor, b.end);
  }
  const dayEnd = Math.max(DAY_END_MINUTES, ...blocks.map((b) => b.end));
  if (dayEnd - cursor >= minGap) gaps.push({ start: cursor, end: dayEnd });
  return { from, to, blocks: blocks.filter((b) => b.end > from * 60), untimed, gaps, now, earlier };
}

export interface DayLoad {
  /** Estimated minutes still to do today. */
  needed: number;
  /** Minutes left until the end of the working day. */
  available: number;
  /** Open tasks without an estimate (counted as nothing). */
  unestimated: number;
  state: "fits" | "tight" | "over";
}

/** Whether the rest of today's estimated work fits in what is left of the day. */
export function dayLoad(open: Task[], now: number, timezone: string, today: string): DayLoad {
  let needed = 0, unestimated = 0;
  for (const task of open) {
    if (!task.estimateMinutes) { unestimated++; continue; }
    // A timed task that has already started only needs what is left of it.
    if (task.scheduledAt && localDate(task.scheduledAt, timezone) === today) {
      const start = minutesOf(task.scheduledAt, timezone);
      needed += Math.max(0, Math.min(task.estimateMinutes, start + task.estimateMinutes - now));
    } else needed += task.estimateMinutes;
  }
  const available = Math.max(0, DAY_END_MINUTES - now);
  const state = needed > available ? "over" : needed > available * 0.85 ? "tight" : "fits";
  return { needed, available, unestimated, state };
}

export function durationLabel(minutes: number, language: string): string {
  const en = language === "en";
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (!hours) return en ? `${rest} min` : `${rest} 分钟`;
  if (!rest) return en ? `${hours} h` : `${hours} 小时`;
  return en ? `${hours} h ${rest} min` : `${hours} 小时 ${rest} 分`;
}
