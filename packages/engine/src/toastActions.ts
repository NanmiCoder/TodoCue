import { randomBytes } from "node:crypto";
import { isTodoCueError } from "@todocue/shared";
import type { TaskEngine } from "./engine.js";
import type { NotificationPayload, ToastActionGrant } from "./notifier.js";

const validId = (id: string | undefined): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const positive = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
const newTicket = () => randomBytes(32).toString("hex");

interface Target {
  kind: "task" | "periodic";
  target: string;
  version: number;
  reminder: string;
  round: number | null;
}

interface GrantRow extends Target {
  complete: string;
  snooze10: string;
  snooze60: string;
  issued: number;
  expires: number;
}

export type ToastActionResult =
  | { ok: true; action: "complete" | "snooze10" | "snooze60"; taskId: string }
  | { ok: true; action: "complete" | "snooze10" | "snooze60"; periodicId: string };

/**
 * One-time notification buttons (complete, snooze 10 / 60 minutes) in `toast_actions`.
 * Only hashes of the tickets are stored; `digest` binds them to the caller's data directory.
 */
export class ToastActionStore {
  constructor(private readonly engine: TaskEngine, private readonly digest: (ticket: string) => string) {}

  /** The reminder a notification is still allowed to act on, or undefined once it went stale. */
  private currentTarget(payload: Partial<NotificationPayload>): Target | undefined {
    const { engine } = this;
    const { taskId, taskVersion, reminderId, periodicId, occurrenceId, round } = payload;
    if (validId(taskId) && positive(taskVersion) && validId(reminderId) && periodicId === undefined
      && occurrenceId === undefined && round === undefined) {
      const current = engine.statement(`SELECT 1 FROM tasks t JOIN reminders r ON r.task_id = t.id
        WHERE t.id = ? AND t.version = ? AND t.status = 'todo' AND r.id = ? AND r.fire_at = t.reminder_at
        AND r.status IN ('pending', 'submitted', 'missed')
        AND (r.fire_at <= ? OR (r.status = 'pending' AND t.priority = 'medium' AND r.fire_at <= ?))`)
        .get(taskId, taskVersion, reminderId, engine.nowIso(), new Date(engine.now().getTime() + 10 * 60_000).toISOString());
      if (current) return { kind: "task", target: taskId, version: taskVersion, reminder: reminderId, round: null };
    } else if (validId(periodicId) && validId(occurrenceId) && positive(round) && taskId === undefined
      && reminderId === undefined && taskVersion === undefined) {
      const rule = engine.periodic.get(periodicId);
      const occurrence = rule.currentOccurrence;
      if (rule.enabled && rule.id === periodicId && occurrence?.id === occurrenceId && occurrence.ruleId === periodicId
        && occurrence.ruleVersion === rule.version && occurrence.round === round && occurrence.result === "pending"
        && ((occurrence.delivery === "claimed" && occurrence.channel === "system")
          || (occurrence.delivery === "submitted" && occurrence.channel === "windows-toast"))) {
        return { kind: "periodic", target: periodicId, version: rule.version, reminder: occurrenceId, round };
      }
    }
  }

  /** Issues fresh tickets for a notification about to be shown, replacing older ones for the same target. */
  grant(payload: Partial<NotificationPayload>): ToastActionGrant | undefined {
    const { engine } = this;
    return engine.tx(() => {
      const target = this.currentTarget(payload);
      if (!target) return;
      const issued = engine.now().getTime();
      const expires = issued + (target.kind === "task" ? 240 : 15) * 60_000;
      const tickets = { complete: newTicket(), snooze10: newTicket(), snooze60: newTicket() };
      const complete = this.digest(tickets.complete);
      engine.statement("DELETE FROM toast_actions WHERE expires <= ?").run(issued);
      engine.statement(`INSERT OR REPLACE INTO toast_actions
        (kind, target, version, reminder, round, complete, snooze10, snooze60, issued, expires)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(target.kind, target.target, target.version, target.reminder,
        target.round, complete, this.digest(tickets.snooze10), this.digest(tickets.snooze60), issued, expires);
      return { tickets, revoke: () => { engine.statement("DELETE FROM toast_actions WHERE complete = ?").run(complete); } };
    });
  }

  /** Spends a ticket. Returns undefined when it is unknown, expired, or its reminder has moved on. */
  redeem(ticket: string): ToastActionResult | undefined {
    const { engine } = this;
    const hash = this.digest(ticket);
    try {
      return engine.tx(() => {
        const row = engine.statement(`DELETE FROM toast_actions WHERE complete = ? OR snooze10 = ? OR snooze60 = ?
          RETURNING *`).get(hash, hash, hash) as GrantRow | undefined;
        const now = engine.now().getTime();
        if (!row || now < row.issued || now >= row.expires) return;
        const action = hash === row.complete ? "complete" : hash === row.snooze10 ? "snooze10" : "snooze60";
        const minutes = action === "complete" ? undefined : action === "snooze10" ? 10 : 60;
        const expectedVersion = row.version;
        if (row.kind === "task") {
          const taskId = row.target;
          if (!this.currentTarget({ taskId, taskVersion: expectedVersion, reminderId: row.reminder })) return;
          if (minutes === undefined) engine.completeTask(taskId, { expectedVersion });
          else engine.snoozeTask(taskId, { expectedVersion, minutes });
          return { ok: true as const, action, taskId };
        }
        if (row.kind !== "periodic" || row.round === null) return;
        const periodicId = row.target;
        const occurrenceId = row.reminder;
        const round = row.round;
        if (this.currentTarget({ periodicId, occurrenceId, round })?.version !== expectedVersion) return;
        engine.periodic.action(periodicId, {
          action: minutes === undefined ? "complete" : "snooze", occurrenceId, round, expectedVersion, minutes,
        });
        return { ok: true as const, action, periodicId };
      });
    } catch (error) {
      if (!isTodoCueError(error)) throw error;
      return undefined;
    }
  }
}
