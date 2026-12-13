import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { NotificationPayload, TaskEngine, ToastActionGrant } from "@todocue/engine";
import { API_PREFIX, TodoCueError, isTodoCueError } from "@todocue/shared";
import type { AppOptions } from "./app.js";

const requestBody = z.object({ ticket: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const validId = (id: string | undefined): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const positive = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
const newTicket = () => randomBytes(32).toString("hex");
const invalid = () => TodoCueError.invalidState("Notification action is invalid or expired");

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

function currentTarget(engine: TaskEngine, payload: Partial<NotificationPayload>): Target | undefined {
  const { taskId, taskVersion, reminderId, periodicId, occurrenceId, round } = payload;
  if (validId(taskId) && positive(taskVersion) && validId(reminderId) && periodicId === undefined
    && occurrenceId === undefined && round === undefined) {
    const current = engine.db.prepare(`SELECT 1 FROM tasks t JOIN reminders r ON r.task_id = t.id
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

export function registerToastActions(app: FastifyInstance, opts: AppOptions): void {
  const { engine, notifier } = opts;
  const home = opts.doctorInfo().home;
  const scope = path.resolve(home).toLowerCase();
  const digest = (ticket: string) => createHash("sha256").update(scope).update("\0").update(ticket).digest("hex");
  const ensureStore = () => engine.db.exec(`CREATE TABLE IF NOT EXISTS toast_actions (
    kind TEXT NOT NULL, target TEXT NOT NULL, version INTEGER NOT NULL, reminder TEXT NOT NULL, round INTEGER,
    complete TEXT UNIQUE NOT NULL, snooze10 TEXT UNIQUE NOT NULL, snooze60 TEXT UNIQUE NOT NULL,
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (kind, target)
  )`);

  notifier.bindToastActions?.(home, (payload): ToastActionGrant | undefined => engine.tx(() => {
    const target = currentTarget(engine, payload);
    if (!target || !home) return;
    ensureStore();
    const issued = engine.now().getTime();
    const expires = issued + (target.kind === "task" ? 240 : 15) * 60_000;
    const tickets = { complete: newTicket(), snooze10: newTicket(), snooze60: newTicket() };
    const complete = digest(tickets.complete);
    engine.db.prepare("DELETE FROM toast_actions WHERE expires <= ?").run(issued);
    engine.db.prepare(`INSERT OR REPLACE INTO toast_actions
      (kind, target, version, reminder, round, complete, snooze10, snooze60, issued, expires)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(target.kind, target.target, target.version, target.reminder,
      target.round, complete, digest(tickets.snooze10), digest(tickets.snooze60), issued, expires);
    return { tickets, revoke: () => { engine.db.prepare("DELETE FROM toast_actions WHERE complete = ?").run(complete); } };
  }));

  app.post(`${API_PREFIX}/toast-actions`, { bodyLimit: 256 }, async (req) => {
    const parsed = requestBody.safeParse(req.body);
    if (!home || !parsed.success || !req.headers.authorization?.startsWith("Bearer ")
      || req.url.includes("?") || req.headers["idempotency-key"] !== undefined) throw invalid();
    const hash = digest(parsed.data.ticket);
    try {
      const result = engine.tx(() => {
        ensureStore();
        const row = engine.db.prepare(`DELETE FROM toast_actions WHERE complete = ? OR snooze10 = ? OR snooze60 = ?
          RETURNING *`).get(hash, hash, hash) as GrantRow | undefined;
        const now = engine.now().getTime();
        if (!row || now < row.issued || now >= row.expires) return;
        const action = hash === row.complete ? "complete" : hash === row.snooze10 ? "snooze10" : "snooze60";
        const minutes = action === "complete" ? undefined : action === "snooze10" ? 10 : 60;
        const expectedVersion = row.version;
        if (row.kind === "task") {
          const taskId = row.target;
          if (!currentTarget(engine, { taskId, taskVersion: expectedVersion, reminderId: row.reminder })) return;
          if (minutes === undefined) engine.completeTask(taskId, { expectedVersion });
          else engine.snoozeTask(taskId, { expectedVersion, minutes });
          return { ok: true, action, taskId };
        }
        if (row.kind !== "periodic" || row.round === null) return;
        const periodicId = row.target;
        const occurrenceId = row.reminder;
        const round = row.round;
        if (currentTarget(engine, { periodicId, occurrenceId, round })?.version !== expectedVersion) return;
        engine.periodic.action(periodicId, {
          action: minutes === undefined ? "complete" : "snooze", occurrenceId, round, expectedVersion, minutes,
        });
        return { ok: true, action, periodicId };
      });
      if (result) return result;
    } catch (error) {
      if (!isTodoCueError(error)) throw error;
    }
    throw invalid();
  });
}
