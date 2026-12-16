import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TimeString, TodoCueError } from "@todocue/shared";
import { getFocusState } from "./focus.js";
import type { NotificationPayload } from "./notifier.js";
import { addDays, assertTimezone, localDateOf, localDateTimeToUtc, parseInstant, systemTimezone, weekdayOf } from "./time.js";

export interface ReminderPolicy {
  privacy: boolean;
  until: string | null;
  workdays: { start: string; end: string } | null;
  timezone: string;
  skippedUntil: string | null;
  /** Hold ordinary reminders while a camera or microphone is in use (default on). */
  meetingQuiet?: boolean;
}

const filename = "reminder-policy.json";

export function getReminderPolicy(home: string): ReminderPolicy {
  try {
    const policy: ReminderPolicy = JSON.parse(readFileSync(join(home, filename), "utf8"));
    if (typeof policy.privacy !== "boolean") throw TodoCueError.validation("Invalid reminder policy");
    return policy;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { privacy: false, until: null, workdays: null, timezone: systemTimezone(), skippedUntil: null };
  }
}

function workdayEnd(policy: ReminderPolicy, now: Date): string | null {
  if (!policy.workdays) return null;
  const { start, end } = policy.workdays;
  const today = localDateOf(now, policy.timezone);
  for (const date of start < end ? [today] : [addDays(today, -1), today]) {
    if (weekdayOf(date) > 5) continue;
    const from = localDateTimeToUtc(date, start, policy.timezone);
    const to = localDateTimeToUtc(start < end ? date : addDays(date, 1), end, policy.timezone);
    if (to !== policy.skippedUntil && Date.parse(from) <= now.getTime() && now.getTime() < Date.parse(to)) return to;
  }
  return null;
}

function quietDeadline(policy: ReminderPolicy, now: Date): string | null {
  const scheduled = workdayEnd(policy, now);
  if (!policy.until || Date.parse(policy.until) <= now.getTime()) return scheduled;
  return scheduled && scheduled > policy.until ? scheduled : policy.until;
}

export function isQuietTime(home: string, now: Date): boolean {
  return quietDeadline(getReminderPolicy(home), now) !== null;
}

export function nextWorkdayStart(policy: ReminderPolicy, now: Date): string | null {
  if (!policy.workdays) return null;
  const today = localDateOf(now, policy.timezone);
  for (let offset = 0; offset <= 3; offset++) {
    const date = addDays(today, offset);
    if (weekdayOf(date) > 5) continue;
    const from = localDateTimeToUtc(date, policy.workdays.start, policy.timezone);
    if (Date.parse(from) > now.getTime()) return from;
  }
  return null;
}

export function updateReminderPolicy(home: string, now: Date, timezone: string,
  changes: Partial<Pick<ReminderPolicy, "privacy" | "until" | "workdays" | "meetingQuiet">> & { minutes?: 30 | 60 }): ReminderPolicy {
  const policy = getReminderPolicy(home);
  policy.timezone = assertTimezone(timezone);
  if (changes.privacy !== undefined) policy.privacy = changes.privacy;
  if (changes.meetingQuiet !== undefined) policy.meetingQuiet = changes.meetingQuiet;
  if (changes.workdays !== undefined) {
    const window = changes.workdays;
    if (window && (!TimeString.safeParse(window.start).success || !TimeString.safeParse(window.end).success || window.start === window.end)) {
      throw TodoCueError.validation("Choose different weekday start and end times");
    }
    policy.workdays = window;
    policy.skippedUntil = null;
  }
  if (changes.until === null) {
    policy.until = null;
    policy.skippedUntil = workdayEnd(policy, now) ?? policy.skippedUntil;
  } else if (changes.minutes !== undefined || changes.until !== undefined) {
    const until = changes.minutes !== undefined ? new Date(now.getTime() + changes.minutes * 60_000).toISOString()
      : parseInstant(changes.until!, timezone, "until");
    if (Date.parse(until) <= now.getTime()) throw TodoCueError.validation("Choose a future time");
    policy.until = until;
  }
  mkdirSync(home, { recursive: true });
  const temporary = join(home, `${filename}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(policy), { mode: 0o600 });
    renameSync(temporary, join(home, filename));
  } finally {
    rmSync(temporary, { force: true });
  }
  return policy;
}

/** How long a detected meeting holds reminders before it is looked at again. */
export const MEETING_HOLD_MS = 60_000;

export function reminderPolicyState(home: string | undefined, now: Date, inMeeting = false) {
  const policy = home ? getReminderPolicy(home) : null;
  const quietUntil = policy ? quietDeadline(policy, now) : null;
  const focus = home ? getFocusState(home) : null;
  const focusUntil = focus && !focus.paused && focus.remainingSeconds > 0
    ? new Date(focus.endsAt ?? now.getTime() + focus.remainingSeconds * 1000).toISOString() : null;
  // A meeting has no known end: hold for a minute at a time while the camera or microphone is on.
  const meetingUntil = inMeeting && policy?.meetingQuiet !== false ? new Date(now.getTime() + MEETING_HOLD_MS).toISOString() : null;
  return { policy, privacy: policy?.privacy ?? false, busy: !!(quietUntil || focusUntil || meetingUntil), quietUntil, focusUntil, meetingUntil };
}

export function notificationContent(payload: NotificationPayload, privacy: boolean): NotificationPayload {
  if (!privacy) return payload;
  return { ...payload, title: "TodoCue", subtitle: undefined, body: "你有一条新提醒。",
    english: { title: "TodoCue", body: "You have a new reminder." } };
}
