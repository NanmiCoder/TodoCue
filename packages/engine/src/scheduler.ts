import type { Reminder, Task } from "@todocue/shared";
import type { TaskEngine } from "./engine.js";
import type { NotificationPayload, NotificationSink } from "./notifier.js";
import { nextWorkdayStart, notificationContent, reminderPolicyState } from "./reminderPolicy.js";
import { reminderFromRow, type ReminderRow } from "./rows.js";
import { endOfLocalDay, formatLocal } from "./time.js";

const PREVIEW_MS = 10 * 60_000;
const FOLLOW_UP_MS = 5 * 60_000;
const MAX_FOLLOW_UPS = 2;

/** One reminder's delivery state, kept in the `reminders` delivery columns (schema v8). */
interface DeliveryState {
  previewed?: boolean;
  deferred?: boolean;
  followUp?: { at: number; round: number; version: number };
}

/** A reminder queued for one delivery stage; `round` / `version` describe its follow-up, if any. */
interface Pending { reminder: Reminder; round: number; version: number | null }
interface Supplemental extends Pending { at: number; stage: "preview" | "followUp" }
type PolicyState = ReturnType<typeof reminderPolicyState>;
type Stage = "preview" | "due" | "missed" | "deferred" | "followUp";

function blockedUntil(state: PolicyState, priority: Task["priority"]): number {
  // Urgent reminders get through focus and meetings, as they always have through focus.
  return Math.max(state.quietUntil ? Date.parse(state.quietUntil) : 0,
    priority !== "high" && state.focusUntil ? Date.parse(state.focusUntil) : 0,
    priority !== "high" && state.meetingUntil ? Date.parse(state.meetingUntil) : 0);
}

export interface SchedulerOptions {
  engine: TaskEngine;
  notifier: NotificationSink;
  home?: string;
  tickMs?: number;
  /** Reminders older than this at delivery time are treated as missed (default 2 min). */
  missedGraceMs?: number;
  sleepGapMs?: number;
  /** Camera/microphone use as a meeting hint (Windows); ordinary reminders wait until it ends. */
  meeting?: { inMeeting(now?: number): boolean };
  /** Backoff after the Nth failed delivery; the last entry repeats (default 30s, 2m, 5m, 15m). */
  retryDelaysMs?: number[];
  /** A reminder that still cannot be delivered this long after its time becomes `failed` (default 24h). */
  giveUpAfterMs?: number;
  /** On startup/wake, `failed` reminders newer than this are queued again (default 24h). */
  requeueWindowMs?: number;
  log?: (msg: string) => void;
}

/**
 * Drives reminder delivery and day rollover. All decisions are made from
 * persisted state so a restart never loses or duplicates reminders.
 */
export class Scheduler {
  private readonly engine: TaskEngine;
  private home?: string;
  private readonly meeting?: { inMeeting(now?: number): boolean };
  private readonly notifier: NotificationSink;
  private readonly tickMs: number;
  private readonly missedGraceMs: number;
  private readonly sleepGapMs: number;
  private readonly retryDelaysMs: number[];
  private readonly giveUpAfterMs: number;
  private readonly requeueWindowMs: number;
  private readonly log: (msg: string) => void;
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private rescheduleQueued = false;
  private lastObservedAt: number | null = null;
  private nextRunAt: number | null = null;
  private quietTransitionAt = Infinity;
  private lastDate: string;
  private running = false;
  private ticking: Promise<void> | null = null;

  get isTicking(): boolean {
    return this.ticking !== null;
  }

  /** Wall-clock time (ms) the last tick started; `doctor` uses it to spot a stalled scheduler. */
  get lastTickStartedAt(): number | null {
    return this.lastStartedAt;
  }
  private lastStartedAt: number | null = null;

  get nextTickAt(): number | null {
    return this.nextRunAt;
  }

  constructor(opts: SchedulerOptions) {
    this.engine = opts.engine;
    if (opts.home) this.setReminderHome(opts.home);
    this.notifier = opts.notifier;
    this.meeting = opts.meeting;
    this.missedGraceMs = opts.missedGraceMs ?? 120_000;
    this.sleepGapMs = opts.sleepGapMs ?? 30_000;
    this.tickMs = Math.max(1, Math.min(opts.tickMs ?? 5_000, Math.floor(this.sleepGapMs / 2)));
    this.retryDelaysMs = opts.retryDelaysMs?.length ? opts.retryDelaysMs : [30_000, 120_000, 300_000, 900_000];
    this.giveUpAfterMs = opts.giveUpAfterMs ?? 24 * 3_600_000;
    this.requeueWindowMs = opts.requeueWindowMs ?? 24 * 3_600_000;
    this.log = opts.log ?? (() => {});
    this.lastDate = this.engine.today();
  }

  setReminderHome(home: string): void {
    this.home = home;
    this.engine.periodic.setReminderHome(home);
    if (this.running) this.reschedule();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.engine.ensureSeriesInstances();
    this.requeueFailed("startup");
    this.maintain();
    this.unsubscribe = this.engine.onEvent(({ type }) => {
      if (type !== "reminder.updated" && type !== "periodic.created" && type !== "periodic.updated"
        && type !== "task.updated" && type !== "task.deleted") return;
      if (this.ticking || this.rescheduleQueued) return;
      this.rescheduleQueued = true;
      queueMicrotask(() => {
        this.rescheduleQueued = false;
        this.reschedule();
      });
    });
    void this.safeTick(true);
  }

  stop(): void {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }

  private retry(): void {
    if (!this.running) return;
    this.nextRunAt = this.engine.now().getTime() + this.tickMs;
    this.timer = setTimeout(() => void this.safeTick(false), this.tickMs);
    this.timer.unref?.();
  }

  private reschedule(): void {
    if (!this.running || this.ticking) return;
    this.clearTimer();
    try {
      const deadline = Math.min(
        this.nextTaskWake(),
        this.engine.periodic.nextWakeAtMs(),
        Date.parse(endOfLocalDay(this.lastDate, this.engine.timezone)),
      );
      const nowMs = this.engine.now().getTime();
      const jumped = this.clockJumped(nowMs);
      if (!jumped) this.lastObservedAt = nowMs;
      this.nextRunAt = jumped ? nowMs : Math.max(nowMs, deadline);
      this.armTimer(this.nextRunAt - nowMs);
    } catch (error) {
      this.log(`scheduler planning failed: ${(error as Error).stack ?? String(error)}`);
      this.retry();
    }
  }

  private clockJumped(nowMs: number): boolean {
    return this.lastObservedAt !== null && (nowMs < this.lastObservedAt || nowMs - this.lastObservedAt > this.sleepGapMs);
  }

  private armTimer(remainingMs: number): void {
    const delay = Math.max(1, Math.min(remainingMs, this.tickMs));
    this.timer = setTimeout(() => {
      if (!this.running || this.nextRunAt === null) return;
      const nowMs = this.engine.now().getTime();
      const remaining = this.nextRunAt - nowMs;
      if (remaining <= 0 || this.clockJumped(nowMs)) {
        void this.safeTick(false);
        return;
      }
      this.lastObservedAt = nowMs;
      if (delay === this.tickMs && remaining >= delay) this.timer?.refresh();
      else this.armTimer(remaining);
    }, delay);
    this.timer.unref?.();
  }

  /** Timer-driven pass: a failure is logged, never an unhandled rejection that takes the runtime down. */
  private async safeTick(catchUp: boolean): Promise<void> {
    try {
      await this.tick(catchUp);
    } catch (e) {
      this.log(`scheduler tick failed: ${(e as Error).stack ?? String(e)}`);
    }
  }

  /** Run one scheduler pass. `catchUp` forces missed-reminder handling (startup / wake). */
  async tick(catchUp = false): Promise<void> {
    if (this.ticking) return this.ticking;
    this.clearTimer();
    this.ticking = this.runTick(catchUp);
    try {
      await this.ticking;
    } catch (error) {
      this.retry();
      throw error;
    } finally {
      this.ticking = null;
    }
    this.reschedule();
  }

  private async runTick(catchUp: boolean): Promise<void> {
    const nowMs = this.engine.now().getTime();
    const wokeUp = this.lastObservedAt !== null && nowMs - this.lastObservedAt > this.sleepGapMs;
    this.lastStartedAt = nowMs;
    if (nowMs >= this.quietTransitionAt) {
      this.quietTransitionAt = Infinity;
      this.engine.emit("reminder.updated", "policy");
    }
    if (wokeUp) {
      this.log(`detected sleep/wake gap; catching up missed reminders`);
      this.requeueFailed("wake");
    }

    const today = this.engine.today();
    if (today !== this.lastDate) {
      const n = this.engine.ensureSeriesInstances();
      this.lastDate = today;
      this.engine.emit("day.changed", today);
      this.log(`day changed to ${today}; generated ${n} recurring instances`);
      this.maintain();
    }

    try {
      await Promise.all([
        this.engine.periodic.tick(this.notifier, catchUp || wokeUp, !catchUp && wokeUp ? this.lastObservedAt : null),
        this.deliverTaskReminders(nowMs),
      ]);
    } finally {
      // Measured from the end of the pass: a slow delivery (several 15s helper timeouts in a row)
      // must not look like the machine slept and flip periodic reminders into "expired".
      this.lastObservedAt = this.engine.now().getTime();
    }
  }

  /** Daily housekeeping; a failure is logged and never blocks reminder delivery. */
  private maintain(): void {
    try {
      const { idempotency, trash } = this.engine.maintain();
      if (idempotency || trash) this.log(`maintenance: pruned ${idempotency} idempotency record(s), purged ${trash} trashed task(s)`);
    } catch (error) {
      this.log(`maintenance failed: ${(error as Error).stack ?? String(error)}`);
    }
  }

  private requeueFailed(reason: string): void {
    const n = this.engine.requeueFailedReminders(this.requeueWindowMs);
    if (n > 0) this.log(`re-queued ${n} failed reminder(s) after ${reason}`);
  }

  private failureOptions(r: Reminder): { retryInMs: number; giveUpAt: string } {
    const delay = this.retryDelaysMs[Math.min(r.attempts, this.retryDelaysMs.length - 1)]!;
    return { retryInMs: delay, giveUpAt: new Date(new Date(r.fireAt).getTime() + this.giveUpAfterMs).toISOString() };
  }

  /** Writes one reminder's delivery state; `null` puts it back to its initial value. */
  private setDelivery(id: string, state: DeliveryState | null): void {
    this.engine.statement(`UPDATE reminders SET previewed = ?, deferred = ?, follow_up_at = ?, follow_up_round = ?,
      follow_up_version = ? WHERE id = ?`).run(state?.previewed ? 1 : 0, state?.deferred ? 1 : 0,
      state?.followUp ? new Date(state.followUp.at).toISOString() : null, state?.followUp?.round ?? 0,
      state?.followUp?.version ?? null, id);
  }

  /** Previews and follow-ups that are due now or later, read straight from the reminder rows. */
  private supplemental(nowMs: number): Supplemental[] {
    // CROSS JOIN keeps reminders as the outer loop so each branch walks its own index:
    // the pending branch reminders_pending_idx, the follow-up branch reminders_follow_up_idx.
    const rows = this.engine.statement(`SELECT r.*, t.priority, t.version FROM reminders r CROSS JOIN tasks t ON t.id = r.task_id
      WHERE r.status = 'pending' AND r.fire_at > ? AND r.previewed = 0
        AND t.status = 'todo' AND t.reminder_at = r.fire_at AND t.priority = 'medium'
      UNION ALL
      SELECT r.*, t.priority, t.version FROM reminders r CROSS JOIN tasks t ON t.id = r.task_id
      WHERE r.follow_up_at >= ? AND r.status = 'submitted'
        AND t.status = 'todo' AND t.reminder_at = r.fire_at AND t.priority = 'high' AND t.version = r.follow_up_version`)
      .all(new Date(nowMs).toISOString(), new Date(nowMs - this.missedGraceMs).toISOString()) as
      (ReminderRow & Pick<Task, "priority" | "version">)[];
    const events: Supplemental[] = [];
    for (const row of rows) {
      if (row.status === "pending") {
        const at = Date.parse(row.fire_at) - PREVIEW_MS;
        if (Date.parse(row.created_at) <= at && nowMs - at <= this.missedGraceMs) {
          events.push({ reminder: reminderFromRow(row), at, stage: "preview", round: 0, version: row.version });
        }
      } else {
        const at = Date.parse(row.follow_up_at!);
        if (nowMs - at <= this.missedGraceMs) {
          events.push({ reminder: reminderFromRow(row), at, stage: "followUp", round: row.follow_up_round, version: row.version });
        }
      }
    }
    return events;
  }

  private nextTaskWake(): number {
    const now = this.engine.now();
    const policy = reminderPolicyState(this.home, now, this.meeting?.inMeeting(now.getTime()));
    const transition = policy.quietUntil ?? (policy.policy && nextWorkdayStart(policy.policy, now));
    this.quietTransitionAt = transition ? Date.parse(transition) : Infinity;
    let next = this.engine.nextReminderAtMs();
    if (policy.busy && next <= now.getTime()) {
      next = Infinity;
      const rows = this.engine.statement(`SELECT r.fire_at, r.next_attempt_at, r.deferred, t.priority FROM reminders r
        JOIN tasks t ON t.id = r.task_id WHERE r.status = 'pending'`).iterate() as
        Iterable<Pick<ReminderRow, "fire_at" | "next_attempt_at" | "deferred"> & Pick<Task, "priority">>;
      for (const row of rows) {
        const gate = row.deferred ? blockedUntil(policy, row.priority) : 0;
        next = Math.min(next, Math.max(gate, Date.parse(row.next_attempt_at ?? row.fire_at), Date.parse(row.fire_at)));
      }
    }
    for (const event of this.supplemental(now.getTime())) next = Math.min(next, event.at);
    return Math.min(next, this.quietTransitionAt);
  }

  private async deliverTaskReminders(nowMs: number): Promise<void> {
    const due = this.engine.dueReminders();
    const deferred = due.length ? new Set(this.engine.statement(
      "SELECT id FROM reminders WHERE status = 'pending' AND deferred = 1",
    ).pluck().all() as string[]) : new Set<string>();
    // Follow-ups that slipped past the grace window are never offered again; drop them so the
    // partial index only holds live ones.
    this.engine.statement(`UPDATE reminders SET follow_up_at = NULL, follow_up_round = 0, follow_up_version = NULL
      WHERE follow_up_at < ?`).run(new Date(nowMs - this.missedGraceMs).toISOString());
    const events = this.supplemental(nowMs);
    const groups = new Map<string, { stage: Stage; items: Pending[] }>();
    const append = (stage: Stage, item: Pending, instant = "") => {
      const key = `${stage}:${instant}`;
      const group = groups.get(key) ?? { stage, items: [] };
      group.items.push(item);
      groups.set(key, group);
    };
    for (const reminder of due) {
      const item = { reminder, round: 0, version: null };
      if (deferred.has(reminder.id)) append("deferred", item);
      else if (nowMs - Date.parse(reminder.fireAt) > this.missedGraceMs) append("missed", item);
      else append("due", item, reminder.fireAt);
    }
    for (const event of events) {
      if (event.at <= nowMs) append(event.stage, event, String(event.at));
    }
    const ordered = [...groups.values()].sort((left, right) => Number(left.stage === "missed") - Number(right.stage === "missed"));
    for (const group of ordered) await this.deliverGroup(group.items, group.stage);
  }

  private async deliverGroup(items: Pending[], stage: Stage): Promise<void> {
    const now = this.engine.now();
    const policy = reminderPolicyState(this.home, now, this.meeting?.inMeeting(now.getTime()));
    const tasks = this.engine.tasksById(items.map(({ reminder }) => reminder.taskId));
    const primary = stage !== "preview" && stage !== "followUp";
    const late = stage === "missed" || stage === "deferred";
    const ready: { reminder: Reminder; task: Task; round: number }[] = [];
    for (const { reminder, round, version } of items) {
      const task = tasks.get(reminder.taskId);
      if (!task || task.status !== "todo" || task.reminderAt !== reminder.fireAt) {
        if (primary) this.engine.markReminderFailed(reminder.id, "task state changed before delivery");
        this.setDelivery(reminder.id, null);
        continue;
      }
      if (stage === "preview" && (task.priority !== "medium" || Date.parse(reminder.fireAt) <= now.getTime())) continue;
      if (stage === "followUp" && (task.priority !== "high" || version !== task.version)) continue;
      if (blockedUntil(policy, task.priority)) {
        if (primary) this.setDelivery(reminder.id, { deferred: true });
        else this.setDelivery(reminder.id, stage === "preview" ? { previewed: true } : null);
        continue;
      }
      ready.push({ reminder, task, round });
    }
    if (!ready.length) return;
    if (primary && !policy.privacy) this.engine.emitReminderCue(ready.map(({ reminder }) => reminder.id), late);
    const summary = ready.length > 1 || stage === "deferred";
    const payload = summary ? this.summaryPayload(stage, ready.map(({ task }) => task))
      : this.singlePayload(stage, ready[0]!.reminder, ready[0]!.task);
    if (ready.length === 1) {
      const { task, reminder } = ready[0]!;
      payload.taskId = task.id;
      payload.taskVersion = task.version;
      payload.reminderId = reminder.id;
    }
    let channel: string;
    try {
      channel = await this.notifier.deliver(notificationContent(payload, policy.privacy));
    } catch (error) {
      const message = (error as Error).message;
      for (const { reminder } of ready) {
        if (primary) this.engine.markReminderFailed(reminder.id, message, this.failureOptions(reminder));
        else this.setDelivery(reminder.id, stage === "preview" ? { previewed: true } : null);
      }
      this.log(`reminder ${stage} failed: ${message}`);
      return;
    }
    for (const { task, reminder, round } of ready) {
      if (primary) this.engine.markReminderSubmitted(reminder.id, summary ? `summary:${channel}` : channel, late ? "missed" : "submitted");
      if (stage === "preview") this.setDelivery(reminder.id, { previewed: true });
      else if (!late && task.priority === "high" && round + 1 <= MAX_FOLLOW_UPS) {
        this.setDelivery(reminder.id, { followUp: { at: this.engine.now().getTime() + FOLLOW_UP_MS, round: round + 1, version: task.version } });
      } else this.setDelivery(reminder.id, null);
    }
    this.log(`delivered ${ready.length} reminder(s) (${stage}) via ${channel}`);
  }

  private firstOpenStep(taskId: string): string | null {
    try {
      const raw = this.engine.statement("SELECT items FROM task_checklists WHERE task_id = ?").pluck().get(taskId) as string | undefined;
      const items = raw ? JSON.parse(raw) as { title?: unknown; checked?: unknown }[] : [];
      const open = items.find((item) => item && item.checked !== true && typeof item.title === "string");
      return open ? (open.title as string).slice(0, 80) : null;
    } catch {
      return null;
    }
  }

  private singlePayload(stage: Stage, reminder: Reminder, task: Task): NotificationPayload {
    const late = stage === "missed";
    const when = formatLocal(reminder.fireAt, task.timezone, "HH:mm");
    const lines: string[] = [], english: string[] = [];
    const addLine = (text: string, translation = text) => {
      lines.push(text);
      english.push(translation);
    };
    if (late) addLine(`错过的提醒（${formatLocal(reminder.fireAt, task.timezone, "M月d日 HH:mm")}）`, `Missed reminder (${formatLocal(reminder.fireAt, task.timezone)})`);
    if (task.project) addLine(`项目：${task.project}`, `Project: ${task.project}`);
    if (task.dueAt) addLine(`截止 ${formatLocal(task.dueAt, task.timezone, "M月d日 HH:mm")}`, `Due ${formatLocal(task.dueAt, task.timezone)}`);
    else if (task.dueDate) addLine(`截止 ${task.dueDate}`, `Due ${task.dueDate}`);
    if (task.notes) addLine(task.notes.split("\n")[0]!.slice(0, 120));
    // Where to start: the first open checklist step, and what is attached.
    const step = this.firstOpenStep(task.id);
    if (step) addLine(`下一步：${step}`, `Next step: ${step}`);
    if (task.attachments.length) addLine(`附件 ${task.attachments.length} 个`, `${task.attachments.length} attachment${task.attachments.length === 1 ? "" : "s"}`);
    const label = stage === "preview" ? "提前 10 分钟" : stage === "followUp" ? "紧急任务 · 再次提醒" : "提醒";
    const englishLabel = stage === "preview" ? "In 10 minutes" : stage === "followUp" ? "Urgent follow-up" : "Reminder";
    return {
      id: task.id, title: task.title, subtitle: late ? undefined : `${label} · ${when}`, body: lines.join("\n") || undefined,
      english: { subtitle: late ? undefined : `${englishLabel} · ${when}`, body: english.join("\n") || undefined },
      thread: "todocue.reminders",
    };
  }

  private summaryPayload(stage: Stage, tasks: Task[]): NotificationPayload {
    const count = tasks.length;
    const shown = tasks.slice(0, 4).map((task) => `• ${task.title}`);
    const more = count - shown.length;
    const body = shown.join("\n");
    const titles = {
      missed: [`错过了 ${count} 条提醒`, `${count} missed reminders`],
      deferred: [`静默期间有 ${count} 条提醒`, `${count} reminder${count === 1 ? "" : "s"} while quiet`],
      preview: [`${count} 项将在 10 分钟后提醒`, `${count} reminders in 10 minutes`],
      followUp: [`${count} 项紧急任务仍待处理`, `${count} urgent follow-ups`],
      due: [`${count} 条任务提醒`, `${count} task reminders`],
    };
    const [title, englishTitle] = titles[stage];
    return {
      id: `todocue-${stage}-${this.engine.nowIso()}`, title: title!, body: more ? `${body}\n… 及另外 ${more} 项` : body,
      english: { title: englishTitle, body: more ? `${body}\n… and ${more} more` : body }, thread: "todocue.reminders",
    };
  }
}
