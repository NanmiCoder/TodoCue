import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z, ZodError, type ZodType } from "zod";
import {
  API_PREFIX,
  CreatePeriodicReminderInput,
  UpdatePeriodicReminderInput,
  PeriodicActionInput,
  PeriodicClaimInput,
  PeriodicReceiptInput,
  PeriodicAwayInput,
  ATTACHMENT_BODY_LIMIT,
  AddAttachmentsInput,
  MoveTaskInput,
  ResetOrderInput,
  UndoOrderInput,
  CreateSeriesInput,
  CreateTaskInput,
  ErrorCodes,
  ListRemindersQuery,
  ListTasksQuery,
  RUNTIME_VERSION,
  SnoozeInput,
  TodoCueError,
  UpdateTaskInput,
  VersionedAction,
  isTodoCueError,
  type DoctorReport,
  type RuntimeEvent,
  ORIGIN_PATTERN,
} from "@todocue/shared";
import type { NotificationSink, Scheduler, TaskEngine } from "@todocue/engine";
import { getFocusState, getReminderPolicy, isQuietTime } from "@todocue/engine";
import { registerChecklists } from "./checklists.js";
import { registerFocus } from "./focus.js";
import { registerInbox } from "./inbox.js";
import { registerPlanner } from "./planner.js";
import { registerProtection } from "./protection.js";
import { registerReminderPolicy } from "./reminderPolicy.js";
import { registerToastActions } from "./toastActions.js";
import { registerWorkflow } from "./workflow.js";
import type { Logger } from "./logger.js";
import { silentLogger } from "./logger.js";

export interface AppOptions {
  engine: TaskEngine;
  notifier: NotificationSink;
  scheduler?: Scheduler;
  token: string;
  logger?: Logger;
  /** Static facts for /doctor. */
  doctorInfo: () => Pick<DoctorReport, "home" | "databasePath" | "schemaVersion" | "baseUrl">;
  extraChecks?: () => Promise<DoctorReport["checks"]> | DoctorReport["checks"];
}

const EVENT_BUFFER = 500;
/** Failed reminders newer than this are re-sent when notifications start working again. */
const REQUEUE_WINDOW_MS = 24 * 3_600_000;

export function buildApp(opts: AppOptions): FastifyInstance {
  const { engine, notifier, token } = opts;
  const log = opts.logger ?? silentLogger;
  const startedAt = Date.now();
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });

  // ---- recent event ring buffer for Last-Event-ID replay ----
  const recent: RuntimeEvent[] = [];
  const sseClients = new Set<FastifyReply>();
  let pingTimer: NodeJS.Timeout | null = null;
  function removeClient(client: FastifyReply): void {
    sseClients.delete(client);
    if (!sseClients.size && pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }
  function broadcast(frame: string): void {
    for (const client of sseClients) {
      try {
        client.raw.write(frame);
      } catch {
        removeClient(client);
      }
    }
  }
  const unsubscribe = engine.onEvent((ev) => {
    recent.push(ev);
    if (recent.length > EVENT_BUFFER) recent.shift();
    if (sseClients.size) broadcast(formatSse(ev));
  });
  // Close hijacked SSE sockets before Fastify waits for active connections.
  // onClose is too late: a visible app would otherwise keep shutdown pending.
  app.addHook("preClose", async () => {
    unsubscribe();
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    for (const client of sseClients) {
      try {
        client.raw.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
  });

  // ---- optional request log (TODOCUE_LOG_HTTP=1) ----
  if (process.env.TODOCUE_LOG_HTTP === "1") {
    app.addHook("onResponse", async (req, reply) => {
      log.info(`${req.method} ${req.url.split("?")[0]} -> ${reply.statusCode} ${reply.elapsedTime.toFixed(1)}ms`);
    });
  }

  // ---- auth ----
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === `${API_PREFIX}/health` || req.url === "/") return;
    const header = req.headers.authorization ?? "";
    // Header only: a token in the URL would end up in logs and history.
    const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    if (!presented || !timingSafeEqualStr(presented, token)) {
      reply.code(401).send(new TodoCueError(ErrorCodes.UNAUTHORIZED, "missing or invalid token").toBody());
      return reply;
    }
  });

  // ---- error mapping ----
  app.setErrorHandler((err, _req, reply) => {
    if (isTodoCueError(err)) {
      reply.code(err.httpStatus).send(err.toBody());
      return;
    }
    if (err instanceof ZodError) {
      reply.code(400).send(
        new TodoCueError(ErrorCodes.VALIDATION_ERROR, "invalid input", err.issues.map((i) => ({ path: i.path.join("."), message: i.message }))).toBody(),
      );
      return;
    }
    const anyErr = err as { statusCode?: number; message?: string; code?: string };
    if (anyErr.statusCode && anyErr.statusCode < 500) {
      reply.code(anyErr.statusCode).send(new TodoCueError(ErrorCodes.VALIDATION_ERROR, anyErr.message ?? "bad request").toBody());
      return;
    }
    log.error(`unhandled error: ${(err as Error).stack ?? String(err)}`);
    reply.code(500).send(new TodoCueError(ErrorCodes.INTERNAL, "internal error").toBody());
  });
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(new TodoCueError(ErrorCodes.NOT_FOUND, `route ${req.method} ${req.url} not found`).toBody());
  });

  // ---- idempotency (POST/PATCH with Idempotency-Key) ----
  app.addHook("preHandler", async (req, reply) => {
    const key = headerString(req, "idempotency-key");
    if (!key || (req.method !== "POST" && req.method !== "PATCH")) return;
    const hash = requestHash(req);
    const existing = engine.idempotencyGet(scopedKey(req, key));
    if (existing) {
      if (existing.requestHash !== hash) {
        reply
          .code(422)
          .send(new TodoCueError(ErrorCodes.IDEMPOTENCY_MISMATCH, "Idempotency-Key was already used with a different request").toBody());
        return reply;
      }
      reply.header("Idempotent-Replayed", "true").code(existing.statusCode).type("application/json").send(existing.body);
      return reply;
    }
  });
  app.addHook("onSend", async (req, reply, payload) => {
    const key = headerString(req, "idempotency-key");
    if (!key || (req.method !== "POST" && req.method !== "PATCH")) return payload;
    if (reply.getHeader("Idempotent-Replayed")) return payload;
    if (reply.statusCode >= 200 && reply.statusCode < 300 && typeof payload === "string") {
      engine.idempotencyPut(scopedKey(req, key), requestHash(req), reply.statusCode, payload);
    }
    return payload;
  });

  // ---- origin and activity (CLI / MCP writes) ----
  /** `cli` or `mcp:<client>` from X-TodoCue-Origin; anything else (the desktop app) is unmarked. */
  const originOf = (req: FastifyRequest): string | undefined => {
    const value = headerString(req, "x-todocue-origin");
    return value && ORIGIN_PATTERN.test(value) ? value : undefined;
  };
  const ACTIONS: [RegExp, string][] = [
    [/^POST \/v1\/tasks$/, "create"], [/^POST \/v1\/series$/, "create_series"],
    [/^PATCH \/v1\/tasks\/[^/]+$/, "update"], [/^DELETE \/v1\/tasks\/[^/]+$/, "delete"],
    [/^POST \/v1\/tasks\/[^/]+\/(complete|reopen|cancel|skip|snooze)$/, "$1"],
    [/^POST \/v1\/series\/[^/]+\/stop$/, "stop_series"],
    [/^(POST|PATCH|DELETE) \/v1\/periodic-reminders.*$/, "periodic"],
    [/^PATCH \/v1\/tasks\/[^/]+\/checklist$/, "checklist"],
  ];
  app.addHook("onSend", async (req, reply, payload) => {
    const origin = originOf(req);
    if (!origin || req.method === "GET" || reply.statusCode >= 300 || reply.getHeader("Idempotent-Replayed")) return payload;
    const route = `${req.method} ${req.url.split("?")[0]}`;
    const match = ACTIONS.find(([pattern]) => pattern.test(route));
    if (!match) return payload;
    let task: { id?: string; title?: string } | undefined;
    try {
      const body = typeof payload === "string" ? JSON.parse(payload) : undefined;
      task = body?.task ?? body?.series ?? body?.tasks?.[0];
    } catch { /* not JSON: record the action without a task */ }
    try {
      const taskId = task?.id ?? /\/v1\/tasks\/([^/?]+)/.exec(req.url)?.[1] ?? null;
      let title = task?.title ?? null;
      if (!title && taskId) try { title = engine.getTask(taskId).title; } catch { /* deleted or unknown */ }
      engine.recordActivity({ origin, action: route.replace(match[0], match[1]), taskId, title });
    } catch { /* the audit trail must never fail the write it describes */ }
    return payload;
  });

  const parse = <T>(schema: ZodType<T>, value: unknown): T => schema.parse(value ?? {});
  const idOf = (req: FastifyRequest): string => (req.params as { id: string }).id;
  const normalizeQuery = (q: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((q ?? {}) as Record<string, unknown>)) {
      if (typeof v === "string" && v.includes(",") && (k === "status")) out[k] = v.split(",");
      else out[k] = v;
    }
    return out;
  };

  // ---- routes ----
  app.get("/", async () => ({ name: "todocue", runtimeVersion: RUNTIME_VERSION }));
  registerReminderPolicy(app, opts);
  registerFocus(app, opts);
  registerPlanner(app, opts);
  registerProtection(app, opts);
  registerWorkflow(app, opts);
  registerInbox(app, opts);
  registerToastActions(app, opts);
  registerChecklists(app, opts);

  app.get(`${API_PREFIX}/desktop/state`, async () => {
    const { home } = opts.doctorInfo();
    const { privacy } = getReminderPolicy(home);
    const focus = getFocusState(home);
    const quiet = isQuietTime(home, engine.now()) || Boolean(focus && !focus.paused);
    return {
      privacy,
      quiet,
      unhandled: privacy || quiet ? [] : engine.unhandledReminders(),
      focus: focus && {
        title: privacy ? "" : focus.title,
        remainingSeconds: focus.remainingSeconds,
        autoPause: focus.autoPause,
        paused: focus.paused,
      },
    };
  });
  app.get(`${API_PREFIX}/health`, async () => ({ ok: true, runtimeVersion: RUNTIME_VERSION, pid: process.pid }));
  app.get(`${API_PREFIX}/context`, async () => engine.context());

  app.get(`${API_PREFIX}/tasks`, async (req) => ({ tasks: engine.listTasks(parse(ListTasksQuery, normalizeQuery(req.query))) }));
  app.post(`${API_PREFIX}/tasks`, { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (req, reply) => {
    const res = engine.createTask(parse(CreateTaskInput, req.body), { origin: originOf(req) });
    reply.code(201);
    return { task: res.task, series: res.series };
  });
  app.get(`${API_PREFIX}/board`, async () => engine.board());
  app.get(`${API_PREFIX}/agent-review`, async () => ({ enabled: engine.agentReview() }));
  app.put(`${API_PREFIX}/agent-review`, async (req) => ({ enabled: engine.setAgentReview(parse(z.object({ enabled: z.boolean() }), req.body).enabled) }));
  app.post(`${API_PREFIX}/tasks/:id/accept`, async (req) => ({ task: engine.acceptTask(idOf(req)) }));
  app.get(`${API_PREFIX}/activity`, async (req) => {
    const limit = Number((req.query as { limit?: string }).limit ?? 200);
    return { entries: engine.listActivity(Number.isFinite(limit) ? limit : 200) };
  });
  app.post(`${API_PREFIX}/tasks/:id/move`, async req => engine.moveTask(idOf(req), parse(MoveTaskInput, req.body)));
  app.post(`${API_PREFIX}/ordering/reset`, async req => engine.resetOrder(parse(ResetOrderInput, req.body)));
  app.post(`${API_PREFIX}/ordering/undo`, async req => engine.undoOrder(parse(UndoOrderInput, req.body)));
  app.get(`${API_PREFIX}/tasks/:id`, async (req) => engine.getTaskDetail(idOf(req)));
  app.patch(`${API_PREFIX}/tasks/:id`, { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (req) => ({ task: engine.updateTask(idOf(req), parse(UpdateTaskInput, req.body)) }));
  app.delete(`${API_PREFIX}/tasks/:id`, async (req) => ({ deleted: true, task: engine.deleteTask(idOf(req), parse(VersionedAction, req.body)) }));
  app.post(`${API_PREFIX}/tasks/:id/complete`, async (req) => ({ task: engine.completeTask(idOf(req), parse(VersionedAction, req.body)) }));
  app.post(`${API_PREFIX}/tasks/:id/reopen`, async (req) => ({ task: engine.reopenTask(idOf(req), parse(VersionedAction, req.body)) }));
  app.post(`${API_PREFIX}/tasks/:id/cancel`, async (req) => ({ task: engine.cancelTask(idOf(req), parse(VersionedAction, req.body)) }));
  app.post(`${API_PREFIX}/tasks/:id/skip`, async (req) => ({ task: engine.skipTask(idOf(req), parse(VersionedAction, req.body)) }));
  app.post(`${API_PREFIX}/tasks/:id/snooze`, async (req) => ({ task: engine.snoozeTask(idOf(req), parse(SnoozeInput, req.body)) }));

  app.get(`${API_PREFIX}/tasks/:id/attachments`, async (req) => ({ attachments: engine.getTask(idOf(req)).attachments }));
  app.post(`${API_PREFIX}/tasks/:id/attachments`, { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (req, reply) => {
    const input = parse(AddAttachmentsInput, req.body);
    const task = engine.updateTask(idOf(req), { addAttachments: input.files, expectedVersion: input.expectedVersion });
    reply.code(201);
    return { task };
  });
  const attachmentIdOf = (req: FastifyRequest) => (req.params as { attachmentId: string }).attachmentId;
  app.get(`${API_PREFIX}/tasks/:id/attachments/:attachmentId`, async (req) => {
    const { attachment, data } = engine.attachments.get(idOf(req), attachmentIdOf(req));
    return { attachment, dataBase64: data.toString("base64") };
  });
  app.get(`${API_PREFIX}/tasks/:id/attachments/:attachmentId/content`, async (req, reply) => {
    const { attachment, data } = engine.attachments.get(idOf(req), attachmentIdOf(req));
    reply.header("X-Content-Type-Options", "nosniff").header("Cache-Control", "private, no-store")
      .header("Content-Disposition", `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(attachment.name)}`)
      .type(attachment.mediaType);
    return data;
  });
  app.delete(`${API_PREFIX}/tasks/:id/attachments/:attachmentId`, async (req) => ({
    task: engine.updateTask(idOf(req), { ...parse(VersionedAction, req.body), removeAttachmentIds: [attachmentIdOf(req)] }),
  }));

  app.get(`${API_PREFIX}/today`, async () => engine.todayView());
  app.get(`${API_PREFIX}/next`, async () => engine.nextView());
  app.get(`${API_PREFIX}/projects`, async () => ({ projects: engine.projects() }));

  app.post(`${API_PREFIX}/series`, async (req, reply) => {
    const res = engine.createSeries(parse(CreateSeriesInput, req.body), { origin: originOf(req) });
    reply.code(201);
    return res;
  });
  app.get(`${API_PREFIX}/series`, async (req) => {
    const status = (req.query as { status?: string }).status;
    if (status && status !== "active" && status !== "stopped") throw TodoCueError.validation("status must be active or stopped");
    return { series: engine.listSeries(status ? { status: status as "active" | "stopped" } : {}) };
  });
  app.get(`${API_PREFIX}/series/:id`, async (req) => ({ series: engine.getSeries(idOf(req)), tasks: engine.getSeriesTasks(idOf(req)) }));
  app.post(`${API_PREFIX}/series/:id/stop`, async (req) => engine.stopSeries(idOf(req), parse(VersionedAction, req.body)));

  app.get(`${API_PREFIX}/reminders`, async (req) => ({ reminders: engine.listReminders(parse(ListRemindersQuery, normalizeQuery(req.query))) }));

  app.get(`${API_PREFIX}/periodic-reminders`, async (req) => ({ reminders: engine.periodic.list((req.query as { q?: string }).q) }));
  app.post(`${API_PREFIX}/periodic-reminders/preview`, async (req) => engine.periodic.preview(parse(CreatePeriodicReminderInput, req.body)));
  app.post(`${API_PREFIX}/periodic-reminders`, async (req, reply) => {
    const reminder = engine.periodic.create(parse(CreatePeriodicReminderInput, req.body));
    reply.code(201); return { reminder };
  });
  app.get(`${API_PREFIX}/periodic-reminders/:id`, async (req) => ({ reminder: engine.periodic.get(idOf(req)) }));
  app.get(`${API_PREFIX}/periodic-reminders/:id/occurrences`, async (req) => ({ occurrences: engine.periodic.history(idOf(req)) }));
  app.patch(`${API_PREFIX}/periodic-reminders/:id`, async (req) => ({ reminder: engine.periodic.update(idOf(req), parse(UpdatePeriodicReminderInput, req.body)) }));
  app.post(`${API_PREFIX}/periodic-reminders/:id/action`, async (req) => {
    const result = engine.periodic.action(idOf(req), parse(PeriodicActionInput, req.body));
    return "deleted" in result ? result : { reminder: result };
  });
  app.post(`${API_PREFIX}/periodic-reminders/away`, async (req) => engine.periodic.away(parse(PeriodicAwayInput, req.body)));
  app.post(`${API_PREFIX}/periodic-reminders/:id/claim`, async (req) => ({ reminder: engine.periodic.claim(idOf(req), parse(PeriodicClaimInput, req.body)) }));
  app.post(`${API_PREFIX}/periodic-reminders/:id/receipt`, async (req) => ({ reminder: engine.periodic.receipt(idOf(req), parse(PeriodicReceiptInput, req.body)) }));

  app.get(`${API_PREFIX}/export`, async () => engine.exportBundle());

  app.get(`${API_PREFIX}/doctor`, async () => {
    const info = opts.doctorInfo();
    const n = await notifier.status();
    const counts = engine.counts();
    const health = engine.reminderDiagnostics();
    const lastTickMs = opts.scheduler?.lastTickStartedAt ?? null;
    const expectedTickMs = opts.scheduler?.nextTickAt ?? lastTickMs;
    const lateByMs = expectedTickMs === null ? 0 : engine.now().getTime() - expectedTickMs;
    const stalled = lateByMs > 60_000;
    const checks: DoctorReport["checks"] = [
      { name: "database", ok: true, level: "ok", detail: `${info.databasePath} (schema v${info.schemaVersion})` },
      {
        name: "notifier",
        ok: n.available,
        level: n.available ? "ok" : "warn",
        detail: n.available ? `helper at ${n.path}` : (n.detail ?? "helper not available"),
      },
      {
        name: "notificationAuthorization",
        ok: n.authorization === "authorized" || n.authorization === "provisional",
        level: n.authorization === "authorized" || n.authorization === "provisional" ? "ok" : n.authorization === "denied" ? "error" : "warn",
        detail:
          n.authorization === "denied"
            ? n.detail === "DisabledByGroupPolicy" ? "Windows notifications are blocked by group policy; contact your administrator"
              : n.detail === "DisabledByManifest" ? "Windows notifications are disabled by the app manifest; reinstall TodoCue"
              : n.registered !== undefined || process.platform === "win32"
                ? "notifications disabled in Windows; enable notifications for Windows and TodoCue under Settings > System > Notifications (or run `todocue doctor --open-notification-settings`)"
                : "notifications denied; macOS only prompts once per app, so enable TodoCueNotifier in System Settings > Notifications (or run `todocue doctor --open-notification-settings`). Tasks still work, reminders will not show"
            : n.authorization === "notDetermined"
              ? "not requested yet; run `todocue doctor --request-notifications`"
              : `authorization: ${n.authorization}`,
      },
      ...(n.degraded
        ? [{ name: "notifierDegraded", ok: false, level: "warn" as const,
            detail: "TodoCueNotifier is missing, so reminders use the osascript fallback: they appear under Script Editor, cannot be clicked through, and may not show at all. Reinstall TodoCue." }]
        : []),
      ...(n.visible === false && (n.authorization === "authorized" || n.authorization === "provisional" || n.registered === false)
        ? [{ name: "notificationsInvisible", ok: false, level: "error" as const,
            detail: n.registered === false
              ? "the toast app identity is not registered, so Windows may discard reminders silently; reinstall TodoCue"
              : `notifications are allowed but nothing would be shown (alert style: ${n.alertStyle ?? "unknown"}); change the style in System Settings > Notifications` }]
        : []),
      {
        name: "failedReminders",
        ok: counts.failedReminders === 0,
        level: counts.failedReminders === 0 ? "ok" : "warn",
        detail: `${counts.failedReminders} failed reminder(s); see todocue reminders --status failed${counts.failedReminders ? " (the app's notification banner can re-send recent ones)" : ""}`,
      },
      {
        name: "reminderDelivery",
        ok: !(health.overduePending > 0 || health.retrying > 0 || stalled),
        level: stalled ? "error" : health.overduePending > 0 || health.retrying > 0 ? "warn" : "ok",
        detail: stalled
          ? `the scheduler is ${Math.round(lateByMs / 1000)}s overdue; reminders are not being delivered`
          : health.retrying > 0 || health.overduePending > 0
            ? `${health.overduePending} reminder(s) overdue, ${health.retrying} being retried${health.lastError ? `; last error: ${health.lastError.message}` : ""}`
            : "reminders are being delivered",
      },
      ...((await opts.extraChecks?.()) ?? []),
    ];
    const report: DoctorReport = {
      runtimeVersion: RUNTIME_VERSION,
      nodeVersion: process.version,
      home: info.home,
      databasePath: info.databasePath,
      schemaVersion: info.schemaVersion,
      timezone: engine.timezone,
      baseUrl: info.baseUrl,
      pid: process.pid,
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      notifier: {
        path: n.path,
        available: n.available,
        authorization: n.authorization,
        detail: n.detail,
        alertStyle: n.alertStyle ?? null,
        ...(n.visible !== undefined ? { visible: n.visible } : {}),
        ...(n.degraded !== undefined ? { degraded: n.degraded } : {}),
        ...(n.registered !== undefined ? { registered: n.registered } : {}),
      },
      reminders: {
        failed: health.recentFailed,
        retrying: health.retrying,
        overduePending: health.overduePending,
        lastError: health.lastError,
        lastTickAt: lastTickMs === null ? null : new Date(lastTickMs).toISOString(),
      },
      counts,
      checks,
    };
    return report;
  });

  app.post(`${API_PREFIX}/notifications/request-authorization`, async () => {
    const s = await notifier.requestAuthorization();
    // Reminders that failed while notifications were off are delivered now, not left lost.
    const requeued = s.authorization === "authorized" || s.authorization === "provisional" ? engine.requeueFailedReminders(REQUEUE_WINDOW_MS) : 0;
    return {
      requeued,
      authorization: s.authorization,
      available: s.available,
      detail: s.detail,
      needsSystemSettings: s.needsSystemSettings === true,
    };
  });
  // Re-sends reminders that failed within the last day, e.g. after the user fixed notification settings.
  app.post(`${API_PREFIX}/reminders/retry-failed`, async () => ({ requeued: engine.requeueFailedReminders(REQUEUE_WINDOW_MS) }));
  app.post(`${API_PREFIX}/notifications/open-settings`, async () => {
    const r = await notifier.openSystemSettings();
    return { ok: r.ok, url: r.url };
  });
  app.post(`${API_PREFIX}/notifications/test`, async (req) => {
    const body = (req.body ?? {}) as { title?: string; body?: string };
    try {
      const channel = await notifier.deliver({
        id: `todocue-test-${Date.now()}`,
        title: body.title ?? "TodoCue 测试通知",
        body: body.body ?? "看到这条通知，说明提醒可以正常显示。",
        english: {
          title: body.title ?? "TodoCue test notification",
          body: body.body ?? "If you can see this message, notifications are working.",
        },
        thread: "todocue.test",
      });
      return { ok: true, channel };
    } catch (e) {
      throw new TodoCueError(ErrorCodes.UNAVAILABLE, (e as Error).message);
    }
  });

  // ---- SSE ----
  app.get(`${API_PREFIX}/events`, async (req, reply) => {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write(`retry: 2000\n: connected\n\n`);
    const lastId = headerString(req, "last-event-id");
    if (lastId && /^\d+$/.test(lastId)) {
      const since = Number.parseInt(lastId, 10);
      for (const ev of recent) if (ev.seq > since) reply.raw.write(formatSse(ev));
    }
    // Always announce the runtime so clients know which process they talk to.
    reply.raw.write(
      formatSse({ seq: 0, type: "runtime.started", at: new Date().toISOString(), id: String(process.pid) }, false),
    );
    sseClients.add(reply);
    reply.raw.once("close", () => removeClient(reply));
    if (!pingTimer) {
      pingTimer = setInterval(() => broadcast(": ping\n\n"), 15_000);
      pingTimer.unref?.();
    }
    // Hijack the reply: Fastify must not end the response.
    reply.hijack();
  });

  return app;
}

function formatSse(ev: RuntimeEvent, withId = true): string {
  return `${withId ? `id: ${ev.seq}\n` : ""}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

function headerString(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function scopedKey(req: FastifyRequest, key: string): string {
  return `${req.method} ${req.url.split("?")[0]} ${key}`;
}

function requestHash(req: FastifyRequest): string {
  return createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
