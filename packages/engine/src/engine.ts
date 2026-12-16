import { randomUUID } from "node:crypto";
import {
  MoveTaskInput,
  ResetOrderInput,
  UndoOrderInput,
  type ListView,
  type OrderedGroup,
  type OrderingState,
  CreateSeriesInput,
  CreateTaskInput,
  ListRemindersQuery,
  ListTasksQuery,
  RUNTIME_VERSION,
  SnoozeInput,
  TodoCueError,
  UpdateTaskInput,
  priorityRank,
  type ContextInfo,
  type DesktopReminderRef,
  type ExportBundle,
  type NextCandidate,
  type NextGroup,
  type Reminder,
  type RuntimeEvent,
  type Series,
  type Task,
  type ActivityEntry,
  type TodayItem,
  type TodayReason,
  type TodayResult,
  type NextResult,
  type EventType,
} from "@todocue/shared";
import { AttachmentStore } from "./attachments.js";
import { PeriodicStore } from "./periodic.js";
import { statementCache, type SqliteDatabase, type SqliteStatement } from "./db.js";
import { newReminderId, newSeriesId, newTaskId } from "./ids.js";
import { installPlannerDeferrals } from "./planner.js";
import {
  reminderFromRow,
  RESET_REMINDER_DELIVERY,
  seriesFromRow,
  seriesToRow,
  taskFromRow,
  taskToRow,
  type ReminderRow,
  type SeriesRow,
  type TaskRow,
} from "./rows.js";
import {
  assertDate,
  addDays,
  assertTimezone,
  compareDates,
  endOfLocalDay,
  formatLocal,
  localDateOf,
  localDateTimeToUtc,
  localIsoOf,
  parseInstant,
  startOfLocalDay,
  systemClock,
  systemTimezone,
  toUtcIso,
  weekdayOf,
  type Clock,
} from "./time.js";

export interface EngineOptions {
  db: SqliteDatabase;
  clock?: Clock;
  /** Overrides the persisted timezone (also persists it). */
  timezone?: string;
  /** How many days ahead recurring instances are generated. */
  horizonDays?: number;
}

export type EventListener = (event: RuntimeEvent) => void;

interface PendingEvent {
  type: EventType;
  id: string | null;
  related?: Record<string, string>;
}

const SNOOZE_DEFAULT_MINUTES = 10;
/** Per-task tables that move to and from the trash with their task (each has a `trash_` twin). */
export const TASK_METADATA = ["task_checklists", "task_stats", "task_origins"] as const;
/** Activity older than this is dropped by `maintain()`. */
export const ACTIVITY_RETENTION_MS = 30 * 24 * 3_600_000;
/** How long a deleted task stays in the Trash before `maintain()` purges it. */
export const TRASH_RETENTION_MS = 7 * 24 * 3_600_000;

interface SortKey {
  status: number;
  finished: string;
  future: boolean;
  futureDate: string;
  group: number;
  priority: number;
  due: string | null;
  plan: string | null;
  createdAt: string;
  id: string;
}

export class TaskEngine {
  readonly db: SqliteDatabase;
  readonly clock: Clock;
  readonly timezone: string;
  readonly horizonDays: number;
  readonly attachments: AttachmentStore;
  readonly periodic: PeriodicStore;
  /** Prepared-statement cache for this connection; use it for repeated queries instead of `db.prepare`. */
  readonly statement: (source: string) => SqliteStatement;

  private listeners = new Set<EventListener>();
  private seq = 0;
  private txDepth = 0;
  private pendingEvents: PendingEvent[] = [];
  private boardCache = new Map<string, Task>();
  private boardDataVersion = -1;

  constructor(opts: EngineOptions) {
    this.db = opts.db;
    this.statement = statementCache(this.db);
    this.attachments = new AttachmentStore(this.db);
    this.clock = opts.clock ?? systemClock;
    this.horizonDays = opts.horizonDays ?? 30;
    this.timezone = this.resolveTimezone(opts.timezone);
    this.periodic = new PeriodicStore(this.db, this.clock, this.timezone, (type, id, related) => this.emit(type, id, related));
    installPlannerDeferrals(this);
  }

  // ---------------------------------------------------------------------
  // Settings / context
  // ---------------------------------------------------------------------

  private resolveTimezone(override?: string): string {
    if (override) {
      assertTimezone(override);
      this.setSetting("timezone", override);
      return override;
    }
    const stored = this.getSetting("timezone");
    if (stored) return stored;
    const tz = systemTimezone();
    this.setSetting("timezone", tz);
    return tz;
  }

  getSetting(key: string): string | null {
    const row = this.statement("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.statement("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  now(): Date {
    return this.clock.now();
  }

  nowIso(): string {
    return toUtcIso(this.now());
  }

  today(): string {
    return localDateOf(this.now(), this.timezone);
  }

  context(): ContextInfo {
    const now = this.now();
    const today = localDateOf(now, this.timezone);
    return {
      now: toUtcIso(now),
      timezone: this.timezone,
      today,
      localNow: localIsoOf(now, this.timezone),
      weekday: weekdayOf(today),
      runtimeVersion: RUNTIME_VERSION,
    };
  }

  // ---------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Emit an event outside of any entity transaction (e.g. day change). */
  emit(type: EventType, id: string | null = null, related?: Record<string, string>): void {
    this.queueEvent({ type, id, related });
    if (this.txDepth === 0) this.flushEvents();
  }

  private queueEvent(e: PendingEvent): void {
    this.pendingEvents.push(e);
  }

  private flushEvents(): void {
    const events = this.pendingEvents;
    this.pendingEvents = [];
    const at = this.nowIso();
    for (const e of events) {
      const ev: RuntimeEvent = { seq: ++this.seq, type: e.type, at, id: e.id };
      if (e.related) ev.related = e.related;
      for (const l of this.listeners) {
        try {
          l(ev);
        } catch {
          /* listener errors must not break the engine */
        }
      }
    }
  }

  /** Run fn in a transaction; events are delivered after commit. */
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    try {
      const run = this.db.transaction(fn);
      const result = run();
      this.txDepth--;
      this.flushEvents();
      return result;
    } catch (e) {
      this.txDepth--;
      this.pendingEvents = [];
      throw e;
    }
  }

  // ---------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------

  private taskRow(id: string): TaskRow | undefined {
    return this.statement("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
  }

  private requireTask(id: string): Task {
    const row = this.taskRow(id);
    if (!row) throw TodoCueError.notFound("task", id);
    return this.hydrateTask(row);
  }

  private hydrateTask = (row: TaskRow): Task => {
    const task: Task = { ...taskFromRow(row), attachments: this.attachments.list(row.id) };
    const origin = this.statement("SELECT origin FROM task_origins WHERE task_id = ?").pluck().get(row.id) as string | undefined;
    if (origin) task.origin = origin;
    return task;
  };

  private hydrateRows(rows: TaskRow[]): Task[] {
    if (!rows.length) return [];
    const ids = rows.map(row => row.id);
    const attachments = this.attachments.listMany(ids);
    const origins = new Map((this.statement("SELECT task_id, origin FROM task_origins WHERE task_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as { task_id: string; origin: string }[]).map(row => [row.task_id, row.origin]));
    return rows.map(row => {
      const task: Task = { ...taskFromRow(row), attachments: attachments.get(row.id) ?? [] };
      const origin = origins.get(row.id);
      if (origin) task.origin = origin;
      return task;
    });
  }

  /** Mark tasks as made by `origin` (`cli` or `mcp:<client>`), so the desktop can show and undo them. */
  private stampOrigin(tasks: Task[], origin: string | undefined): void {
    if (!origin) return;
    // With agent review on, what an AI client adds waits for the person before joining the lists.
    const pending = origin.startsWith("mcp") && this.agentReview() ? 1 : 0;
    const stamp = this.statement("INSERT OR REPLACE INTO task_origins (task_id, origin, created_at, pending) VALUES (?, ?, ?, ?)");
    for (const task of tasks) {
      stamp.run(task.id, origin, this.nowIso(), pending);
      task.origin = origin;
    }
  }

  /** Whether tasks created by AI clients wait for confirmation before joining the desktop lists. */
  agentReview(): boolean {
    return this.getSetting("agent.review") === "true";
  }

  setAgentReview(enabled: boolean): boolean {
    this.setSetting("agent.review", String(enabled));
    return enabled;
  }

  /** Ids of AI-created tasks still waiting to be kept. */
  private pendingReview(): Set<string> {
    return new Set(this.statement("SELECT task_id FROM task_origins WHERE pending = 1").pluck().all() as string[]);
  }

  /** Keep an AI-created task: it joins the lists. Discarding one is an ordinary delete. */
  acceptTask(id: string): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.statement("UPDATE task_origins SET pending = 0 WHERE task_id = ?").run(id);
      this.queueEvent({ type: "task.updated", id });
      return task;
    });
  }

  /** Record one write made through the CLI or MCP. */
  recordActivity(entry: { origin: string; action: string; taskId?: string | null; title?: string | null }): void {
    this.statement("INSERT INTO activity (at, origin, action, task_id, title) VALUES (?, ?, ?, ?, ?)")
      .run(this.nowIso(), entry.origin, entry.action, entry.taskId ?? null, entry.title ?? null);
  }

  /** The newest CLI/MCP writes first. */
  listActivity(limit = 200): ActivityEntry[] {
    return (this.statement("SELECT id, at, origin, action, task_id, title FROM activity ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(1000, limit))) as { id: number; at: string; origin: string; action: string; task_id: string | null; title: string | null }[])
      .map(row => ({ id: row.id, at: row.at, origin: row.origin, action: row.action, taskId: row.task_id, title: row.title }));
  }

  pruneActivity(): number {
    return this.statement("DELETE FROM activity WHERE at < ?").run(toUtcIso(new Date(this.now().getTime() - ACTIVITY_RETENTION_MS))).changes;
  }

  getTask(id: string): Task {
    return this.requireTask(id);
  }

  getTaskDetail(id: string): { task: Task; series: Series | null; reminder: Reminder | null } {
    const task = this.requireTask(id);
    const series = task.seriesId ? this.getSeries(task.seriesId) : null;
    const reminderRow = this.statement("SELECT * FROM reminders WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(id) as ReminderRow | undefined;
    return { task, series, reminder: reminderRow ? reminderFromRow(reminderRow) : null };
  }

  private insertTask(task: Task): void {
    const r = taskToRow(task);
    this.statement(
        `INSERT INTO tasks (id, title, notes, project, priority, estimate_minutes, scheduled_date, scheduled_at,
          due_date, due_at, reminder_at, timezone, status, completed_at, series_id, occurrence_date, version, created_at, updated_at)
         VALUES (@id, @title, @notes, @project, @priority, @estimate_minutes, @scheduled_date, @scheduled_at,
          @due_date, @due_at, @reminder_at, @timezone, @status, @completed_at, @series_id, @occurrence_date, @version, @created_at, @updated_at)`,
      )
      .run(r);
  }

  private writeTask(task: Task): void {
    const r = taskToRow(task);
    this.statement(
        `UPDATE tasks SET title=@title, notes=@notes, project=@project, priority=@priority, estimate_minutes=@estimate_minutes,
          scheduled_date=@scheduled_date, scheduled_at=@scheduled_at, due_date=@due_date, due_at=@due_at, reminder_at=@reminder_at,
          timezone=@timezone, status=@status, completed_at=@completed_at, series_id=@series_id, occurrence_date=@occurrence_date,
          version=@version, created_at=@created_at, updated_at=@updated_at WHERE id=@id`,
      )
      .run(r);
  }

  private checkVersion(entity: { id: string; version: number }, expected: number | undefined): void {
    if (expected !== undefined && expected !== entity.version) {
      throw TodoCueError.conflict(entity.id, expected, entity.version);
    }
  }

  /**
   * Apply plan/due/reminder inputs onto a task draft, enforcing exclusivity
   * and parsing instants in the task timezone.
   */
  private applyTimeFields(
    draft: Task,
    input: Pick<UpdateTaskInput, "scheduledDate" | "scheduledAt" | "dueDate" | "dueAt" | "reminderAt">,
  ): void {
    const tz = draft.timezone;
    if (input.scheduledDate != null && input.scheduledAt != null) {
      throw TodoCueError.validation("scheduledDate and scheduledAt are mutually exclusive");
    }
    if (input.dueDate != null && input.dueAt != null) {
      throw TodoCueError.validation("dueDate and dueAt are mutually exclusive");
    }
    if (input.scheduledDate !== undefined) {
      draft.scheduledDate = input.scheduledDate;
      if (input.scheduledDate !== null) draft.scheduledAt = null;
    }
    if (input.scheduledAt !== undefined) {
      draft.scheduledAt = input.scheduledAt === null ? null : parseInstant(input.scheduledAt, tz, "scheduledAt");
      if (input.scheduledAt !== null) draft.scheduledDate = null;
    }
    if (input.dueDate !== undefined) {
      draft.dueDate = input.dueDate;
      if (input.dueDate !== null) draft.dueAt = null;
    }
    if (input.dueAt !== undefined) {
      draft.dueAt = input.dueAt === null ? null : parseInstant(input.dueAt, tz, "dueAt");
      if (input.dueAt !== null) draft.dueDate = null;
    }
    if (input.reminderAt !== undefined) {
      draft.reminderAt = input.reminderAt === null ? null : parseInstant(input.reminderAt, tz, "reminderAt");
    }
  }

  createTask(rawInput: CreateTaskInput, opts: { origin?: string } = {}): { task: Task; series: Series | null } {
    const input = CreateTaskInput.parse(rawInput);
    return this.tx(() => {
      const result = this.createTaskRecord(input);
      this.stampOrigin([result.task], opts.origin);
      if (input.attachments?.length) {
        // Recurrence attachments belong to the first instance, never implicitly to future tasks.
        this.attachments.add(result.task.id, input.attachments, this.nowIso());
        result.task.attachments = this.attachments.list(result.task.id);
      }
      return result;
    });
  }

  private createTaskRecord(rawInput: CreateTaskInput): { task: Task; series: Series | null } {
    const input = CreateTaskInput.parse(rawInput);
    if (input.repeat) return this.createRepeatingTask(input);
    const tz = input.timezone ? assertTimezone(input.timezone) : this.timezone;
    const nowIso = this.nowIso();
    const draft: Task = {
      attachments: [],
      id: newTaskId(),
      title: input.title,
      notes: input.notes ?? null,
      project: emptyToNull(input.project),
      priority: input.priority ?? "none",
      estimateMinutes: input.estimateMinutes ?? null,
      scheduledDate: null,
      scheduledAt: null,
      dueDate: null,
      dueAt: null,
      reminderAt: null,
      timezone: tz,
      status: "todo",
      completedAt: null,
      seriesId: null,
      occurrenceDate: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.applyTimeFields(draft, input);
    return this.tx(() => {
      this.insertTask(draft);
      this.queueEvent({ type: "task.created", id: draft.id });
      this.syncReminder(draft);
      return { task: draft, series: null };
    });
  }

  private createRepeatingTask(input: CreateTaskInput): { task: Task; series: Series } {
    const tz = input.timezone ? assertTimezone(input.timezone) : this.timezone;
    const rule = input.repeat!;
    let scheduledTime: string | null = input.scheduledTime ?? null;
    let startDate: string | null = input.startDate ?? input.scheduledDate ?? null;
    if (input.scheduledAt) {
      const iso = parseInstant(input.scheduledAt, tz, "scheduledAt");
      scheduledTime ??= formatLocal(iso, tz, "HH:mm");
      startDate ??= localDateOf(iso, tz);
    }
    let reminderTime: string | null = input.reminderTime ?? null;
    if (!reminderTime && input.reminderAt) {
      reminderTime = formatLocal(parseInstant(input.reminderAt, tz, "reminderAt"), tz, "HH:mm");
    }
    const created = this.createSeries({
      title: input.title,
      notes: input.notes ?? null,
      project: input.project ?? null,
      priority: input.priority ?? "none",
      estimateMinutes: input.estimateMinutes ?? null,
      rule,
      scheduledTime,
      reminderTime,
      timezone: tz,
      startDate: startDate ?? this.today(),
      endDate: input.endDate ?? null,
    });
    const first = created.tasks[0];
    if (!first) {
      throw TodoCueError.validation("repeat rule produces no instances in the next 30 days", { rule });
    }
    return { task: first, series: created.series };
  }

  updateTask(id: string, rawPatch: UpdateTaskInput): Task {
    const patch = UpdateTaskInput.parse(rawPatch);
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, patch.expectedVersion);
      const draft: Task = { ...task };
      if (patch.timezone !== undefined) draft.timezone = assertTimezone(patch.timezone);
      if (patch.title !== undefined) draft.title = patch.title;
      if (patch.notes !== undefined) draft.notes = patch.notes;
      if (patch.project !== undefined) draft.project = emptyToNull(patch.project);
      if (patch.priority !== undefined) draft.priority = patch.priority;
      if (patch.estimateMinutes !== undefined) draft.estimateMinutes = patch.estimateMinutes;
      this.applyTimeFields(draft, patch);
      if (patch.removeAttachmentIds?.length) this.attachments.remove(id, patch.removeAttachmentIds);
      if (patch.addAttachments?.length) this.attachments.add(id, patch.addAttachments, this.nowIso());
      draft.attachments = this.attachments.list(id);
      this.bump(draft);
      this.writeTask(draft);
      this.queueEvent({ type: "task.updated", id: draft.id });
      this.syncReminder(draft);
      return draft;
    });
  }

  private bump(task: Task): void {
    task.version += 1;
    task.updatedAt = this.nowIso();
  }

  completeTask(id: string, opts: { expectedVersion?: number } = {}): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, opts.expectedVersion);
      if (task.status === "done") return task;
      if (task.status === "cancelled" || task.status === "skipped") {
        throw TodoCueError.invalidState(`task ${id} is ${task.status}; reopen it first`, { id, status: task.status });
      }
      const draft: Task = { ...task, status: "done", completedAt: this.nowIso() };
      this.bump(draft);
      this.writeTask(draft);
      this.queueEvent({ type: "task.updated", id });
      this.cancelPendingReminders(id);
      return draft;
    });
  }

  reopenTask(id: string, opts: { expectedVersion?: number } = {}): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, opts.expectedVersion);
      if (task.status === "todo") return task;
      const draft: Task = { ...task, status: "todo", completedAt: null };
      this.bump(draft);
      this.writeTask(draft);
      // Undo must not re-send reminders whose time already passed.
      this.queueEvent({ type: "task.updated", id });
      if (draft.reminderAt && draft.reminderAt > this.nowIso()) this.syncReminder(draft);
      return draft;
    });
  }

  cancelTask(id: string, opts: { expectedVersion?: number } = {}): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, opts.expectedVersion);
      if (task.status === "cancelled") return task;
      if (task.status === "done") {
        throw TodoCueError.invalidState(`task ${id} is already done`, { id, status: task.status });
      }
      const draft: Task = { ...task, status: "cancelled" };
      this.bump(draft);
      this.writeTask(draft);
      this.queueEvent({ type: "task.updated", id });
      this.cancelPendingReminders(id);
      return draft;
    });
  }

  deleteTask(id: string, opts: { expectedVersion?: number } = {}): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, opts.expectedVersion);
      this.statement("INSERT INTO trash_tasks SELECT *, ? FROM tasks WHERE id = ?").run(this.nowIso(), id);
      this.statement("INSERT INTO trash_attachments SELECT * FROM attachments WHERE task_id = ? ORDER BY rowid").run(id);
      this.statement("INSERT INTO trash_reminders SELECT * FROM reminders WHERE task_id = ?").run(id);
      this.statement("INSERT INTO trash_workflows SELECT task_id, version, context FROM task_workflows WHERE task_id = ?").run(id);
      for (const table of TASK_METADATA) {
        this.statement(`INSERT INTO trash_${table} SELECT * FROM ${table} WHERE task_id = ?`).run(id);
        this.statement(`DELETE FROM ${table} WHERE task_id = ?`).run(id);
      }
      const reminders = this.statement("DELETE FROM reminders WHERE task_id = ?").run(id).changes;
      this.statement("DELETE FROM tasks WHERE id = ?").run(id);
      if (reminders > 0) this.queueEvent({ type: "reminder.updated", id: null, related: { taskId: id } });
      this.queueEvent({ type: "task.deleted", id, ...(task.seriesId ? { related: { seriesId: task.seriesId } } : {}) });
      return task;
    });
  }

  listTrash() {
    return this.statement(`SELECT id, title, project, status, version, deleted_at AS deletedAt,
      (SELECT count(*) FROM trash_attachments WHERE task_id = trash_tasks.id) AS attachmentCount
      FROM trash_tasks ORDER BY deleted_at DESC, rowid DESC`).all() as
      (Pick<Task, "id" | "title" | "project" | "status" | "version"> & { deletedAt: string; attachmentCount: number })[];
  }

  private trashedTask(id: string, expectedVersion: number): Task {
    const row = this.statement("SELECT * FROM trash_tasks WHERE id = ?").get(id) as TaskRow | undefined;
    if (!row) throw TodoCueError.notFound("deleted task", id);
    this.checkVersion(row, expectedVersion);
    return taskFromRow(row);
  }

  private removeFromTrash(id: string): void {
    this.statement("DELETE FROM trash_attachments WHERE task_id = ?").run(id);
    this.statement("DELETE FROM trash_reminders WHERE task_id = ?").run(id);
    for (const table of TASK_METADATA) this.statement(`DELETE FROM trash_${table} WHERE task_id = ?`).run(id);
    this.statement("DELETE FROM trash_tasks WHERE id = ?").run(id);
  }

  purgeTask(id: string, expectedVersion: number): void {
    this.tx(() => {
      this.trashedTask(id, expectedVersion);
      this.removeFromTrash(id);
      this.queueEvent({ type: "task.deleted", id });
    });
  }

  restoreTask(id: string, expectedVersion: number): Task {
    return this.tx(() => {
      const task = this.trashedTask(id, expectedVersion);
      if (this.taskRow(id) || (task.seriesId && this.statement(
        "SELECT 1 FROM tasks WHERE series_id = ? AND occurrence_date = ?",
      ).get(task.seriesId, task.occurrenceDate))) throw TodoCueError.invalidState("Task or occurrence already exists");
      if (task.seriesId && task.status === "todo" && this.getSeries(task.seriesId).status === "stopped") {
        task.seriesId = null;
        task.occurrenceDate = null;
      }
      this.bump(task);
      if (task.status === "todo" && task.reminderAt && task.reminderAt <= task.updatedAt) task.reminderAt = null;
      this.insertTask(task);
      this.statement("INSERT INTO attachments SELECT * FROM trash_attachments WHERE task_id = ? ORDER BY rowid").run(id);
      this.statement("INSERT INTO reminders SELECT * FROM trash_reminders WHERE task_id = ?").run(id);
      this.statement(`UPDATE reminders SET ${RESET_REMINDER_DELIVERY} WHERE task_id = ?`).run(id);
      this.statement("INSERT INTO task_workflows SELECT task_id, version + 1, context, NULL FROM trash_workflows WHERE task_id = ?").run(id);
      for (const table of TASK_METADATA) this.statement(`INSERT INTO ${table} SELECT * FROM trash_${table} WHERE task_id = ?`).run(id);
      this.removeFromTrash(id);
      this.syncReminder(task);
      this.queueEvent({ type: "task.created", id, ...(task.seriesId ? { related: { seriesId: task.seriesId } } : {}) });
      this.queueEvent({ type: "reminder.updated", id: null, related: { taskId: id } });
      return this.requireTask(id);
    });
  }

  skipTask(id: string, opts: { expectedVersion?: number } = {}): Task {
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, opts.expectedVersion);
      if (!task.seriesId) {
        throw TodoCueError.invalidState(`task ${id} is not a repeating instance; skip applies to series instances only`, { id });
      }
      if (task.status === "skipped") return task;
      if (task.status !== "todo") {
        throw TodoCueError.invalidState(`task ${id} is ${task.status}`, { id, status: task.status });
      }
      const draft: Task = { ...task, status: "skipped" };
      this.bump(draft);
      this.writeTask(draft);
      this.queueEvent({ type: "task.updated", id });
      this.cancelPendingReminders(id);
      return draft;
    });
  }

  snoozeTask(id: string, rawInput: SnoozeInput = {}): Task {
    const input = SnoozeInput.parse(rawInput);
    return this.tx(() => {
      const task = this.requireTask(id);
      this.checkVersion(task, input.expectedVersion);
      if (task.status !== "todo") {
        throw TodoCueError.invalidState(`task ${id} is ${task.status}; only open tasks can be snoozed`, { id, status: task.status });
      }
      const now = this.now();
      const until = input.until
        ? parseInstant(input.until, task.timezone, "until")
        : toUtcIso(new Date(now.getTime() + (input.minutes ?? SNOOZE_DEFAULT_MINUTES) * 60_000));
      if (until <= toUtcIso(now)) throw TodoCueError.validation("snooze time must be in the future", { until });
      const draft: Task = { ...task, reminderAt: until };
      this.bump(draft);
      this.writeTask(draft);
      this.queueEvent({ type: "task.updated", id });
      this.syncReminder(draft);
      this.statement("UPDATE reminders SET channel = 'snoozed' WHERE task_id = ? AND status = 'pending'").run(id);
      return draft;
    });
  }

  listTasks(rawQuery: ListTasksQuery = {}): Task[] {
    const q = ListTasksQuery.parse(rawQuery);
    this.ensureSeriesInstances();
    const where: string[] = [];
    const params: unknown[] = [];
    const statuses = q.status === undefined ? ["todo"] : Array.isArray(q.status) ? q.status : [q.status];
    where.push(`status IN (${statuses.map(() => "?").join(",")})`);
    params.push(...statuses);
    if (q.project !== undefined) {
      where.push("project = ?");
      params.push(q.project);
    }
    if (q.seriesId !== undefined) {
      where.push("series_id = ?");
      params.push(q.seriesId);
    }
    if (q.q) {
      // Escape LIKE wildcards so a search for "50%" or "_" matches those characters literally.
      where.push("(title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");
      const like = `%${q.q.replace(/[\\%_]/g, "\\$&")}%`;
      params.push(like, like);
    }
    const rows = this.statement(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY created_at ASC`)
      .all(...params) as TaskRow[];
    let tasks = this.hydrateRows(rows);
    const includeUnscheduled = q.includeUnscheduled ?? true;
    if (q.from || q.to || !includeUnscheduled) {
      tasks = tasks.filter((t) => {
        const d = this.planDate(t);
        if (!d) return includeUnscheduled && !q.from && !q.to;
        if (q.from && compareDates(d, q.from) < 0) return false;
        if (q.to && compareDates(d, q.to) > 0) return false;
        return true;
      });
    }
    const now = this.now();
    const today = localDateOf(now, this.timezone);
    this.sortByTask(tasks, (t) => t, now, today);
    tasks = this.orderTasks(tasks, q.view ?? "all");
    if (q.limit) tasks = tasks.slice(0, q.limit);
    return tasks;
  }

  /** Plan takes precedence; a deadline is a fallback, not a second plan. */
  private planDate(t: Task): string | null {
    return t.scheduledDate ?? (t.scheduledAt ? localDateOf(t.scheduledAt, t.timezone) : null)
      ?? t.dueDate ?? (t.dueAt ? localDateOf(t.dueAt, t.timezone) : null);
  }

  ordering(): OrderingState {
    const row = this.statement("SELECT revision, groups FROM list_ordering WHERE singleton = 1").get() as { revision: number; groups: string };
    return { revision: row.revision, groups: JSON.parse(row.groups) as OrderedGroup[] };
  }

  private listGroup(t: Task, view: ListView): string | null {
    if (view === "all") return t.project ?? "";
    if (view === "upcoming") {
      const date = this.planDate(t);
      return date && date > this.today() ? date : null;
    }
    const now = this.nowIso(), today = this.today();
    const section = this.isOverdue(t, now, today) ? "overdue" : this.isDueToday(t, today) ? "must"
      : (t.scheduledDate ?? (t.scheduledAt ? localDateOf(t.scheduledAt, t.timezone) : "9999")) <= today ? "scheduled" : null;
    return section ? `${today}:${section}` : null;
  }

  private orderTasks(tasks: Task[], view: ListView, { groups } = this.ordering()): Task[] {
    if (!groups.some(group => group.view === view)) return tasks;
    // Sort each partition independently; mixing group-specific ranks in a global
    // comparator would be non-transitive when tasks from several projects interleave.
    const partitions = new Map<string | null, Task[]>();
    for (const task of tasks) {
      if (task.status !== "todo") continue;
      const key = this.listGroup(task, view);
      const items = partitions.get(key) ?? [];
      items.push(task); partitions.set(key, items);
    }
    for (const [key, items] of partitions) {
      const saved = groups.find(g => g.view === view && g.group === key);
      if (!saved) continue;
      const ranks = new Map(saved.taskIds.map((id, i) => [id, i]));
      items.sort((a, b) => (ranks.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    }
    const offsets = new Map<string | null, number>();
    return tasks.map(task => {
      if (task.status !== "todo") return task;
      const key = this.listGroup(task, view), offset = offsets.get(key) ?? 0;
      offsets.set(key, offset + 1);
      return partitions.get(key)![offset]!;
    });
  }

  private boardTasks(nested: boolean): Task[] {
    if (nested) return this.openTasks();
    const dataVersion = this.db.pragma("data_version", { simple: true }) as number;
    const cache = new Map<string, Task>();
    const changed: string[] = [];
    const versions = this.statement("SELECT id, version FROM tasks WHERE status = 'todo'").iterate() as Iterable<Pick<Task, "id" | "version">>;
    for (const { id, version } of versions) {
      const saved = this.boardDataVersion === dataVersion && this.boardCache.get(id);
      if (saved && saved.version === version) cache.set(id, saved);
      else changed.push(id);
    }
    if (changed.length) {
      const rows = this.statement("SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(changed)) as TaskRow[];
      for (const task of this.hydrateRows(rows)) cache.set(task.id, task);
    }
    this.boardDataVersion = dataVersion;
    this.boardCache = cache;
    return Array.from(cache.values(), task => ({ ...task, attachments: task.attachments.map(item => ({ ...item })) }));
  }

  /** One consistent snapshot for the native client, including the mutation revision. */
  board() {
    this.ensureSeriesInstances();
    const nested = this.db.inTransaction;
    return this.tx(() => {
      const context = this.context();
      const ordering = this.ordering();
      const now = new Date(context.now);
      const pending = this.pendingReview();
      const everything = this.boardTasks(nested);
      const review = everything.filter(task => pending.has(task.id));
      const tasks = pending.size ? everything.filter(task => !pending.has(task.id)) : everything;
      this.sortByTask(tasks, (t) => t, now, context.today);
      const today = this.buildToday(tasks, now, ordering);
      const upcoming = tasks.filter(task => (this.planDate(task) ?? "") > context.today);
      return {
        context, today, next: this.buildNext(tasks, now, today),
        all: this.orderTasks(tasks, "all", ordering),
        upcoming: this.orderTasks(upcoming, "upcoming", ordering), ordering,
        /** AI-created tasks waiting to be kept (agent review), oldest first. */
        review,
      };
    });
  }

  private checkOrderingRevision(expected: number): OrderingState {
    const state = this.ordering();
    if (state.revision !== expected) throw TodoCueError.conflict("list ordering", expected, state.revision);
    return state;
  }

  private saveOrdering(groups: OrderedGroup[], before: OrderingState, task?: Task) {
    const token = randomUUID();
    // Keep a single persistent undo receipt. Any later task write invalidates it
    // via the database triggers, so undo never overwrites concurrent edits.
    const undo = { token, groups: before.groups, task: task ? {
      id: task.id, project: task.project, scheduledDate: task.scheduledDate, scheduledAt: task.scheduledAt,
    } : null };
    this.statement("UPDATE list_ordering SET groups = ?, revision = revision + 1, undo = ? WHERE singleton = 1")
      .run(JSON.stringify(groups), JSON.stringify(undo));
    this.queueEvent({ type: "task.updated", id: task?.id ?? null });
    return { ordering: this.ordering(), undoToken: token };
  }

  moveTask(id: string, raw: MoveTaskInput) {
    const input = MoveTaskInput.parse(raw);
    this.ensureSeriesInstances();
    return this.tx(() => {
      const before = this.checkOrderingRevision(input.expectedRevision);
      const task = this.requireTask(id);
      this.checkVersion(task, input.expectedVersion);
      if (task.status !== "todo") throw TodoCueError.invalidState("只能移动未完成任务");
      if (this.listGroup(task, input.view) !== input.sourceGroup) throw TodoCueError.invalidState("任务分组已改变，请刷新后重试");
      if (input.beforeId === id) throw TodoCueError.validation("不能将任务插入自身之前");
      const crossGroup = input.sourceGroup !== input.targetGroup;
      let moved = task;
      if (crossGroup) {
        if (input.view === "today") throw TodoCueError.validation("此分组由截止日期决定，请编辑日期");
        if (input.view === "all") {
          if (input.targetGroup.length > 100 || input.targetGroup.trim() !== input.targetGroup) throw TodoCueError.validation("无效的项目名称");
          moved = this.updateTask(id, { project: input.targetGroup || null, expectedVersion: task.version });
        } else {
          const date = assertDate(input.targetGroup, "targetGroup");
          if (date <= this.today()) throw TodoCueError.validation("即将到来的目标日期必须晚于今天");
          const scheduledAt = task.scheduledAt ? parseInstant(`${date}T${formatLocal(task.scheduledAt, task.timezone, "HH:mm:ss.SSS")}`, task.timezone) : null;
          const dueDate = task.dueDate ?? (task.dueAt ? localDateOf(task.dueAt, task.timezone) : null);
          const pastDeadline = dueDate && (date > dueDate || (scheduledAt && task.dueAt && scheduledAt > task.dueAt));
          if (pastDeadline && !input.allowPastDeadline) throw new TodoCueError("DEADLINE_CONFIRMATION_REQUIRED", "计划晚于截止时间，请确认保留截止日期并改期");
          moved = this.updateTask(id, { scheduledAt, scheduledDate: scheduledAt ? null : date, expectedVersion: task.version });
        }
      }
      const target = this.listTasks({ view: input.view }).filter(t => t.id !== id && this.listGroup(t, input.view) === input.targetGroup);
      const index = input.beforeId === null ? target.length : target.findIndex(t => t.id === input.beforeId);
      if (index < 0) throw TodoCueError.invalidState("目标任务已移动或完成，请刷新后重试");
      target.splice(index, 0, moved);
      const groups = before.groups.map(g => g.view === input.view ? { ...g, taskIds: g.taskIds.filter(t => t !== id) } : g)
        .filter(g => !(g.view === input.view && g.group === input.targetGroup));
      groups.push({ view: input.view, group: input.targetGroup, taskIds: target.map(t => t.id) });
      return { task: moved, ...this.saveOrdering(groups, before, crossGroup ? task : undefined) };
    });
  }

  resetOrder(raw: ResetOrderInput) {
    const input = ResetOrderInput.parse(raw);
    return this.tx(() => {
      const before = this.checkOrderingRevision(input.expectedRevision);
      return this.saveOrdering(before.groups.filter(g => g.view !== input.view || g.group !== input.group), before);
    });
  }

  undoOrder(raw: UndoOrderInput) {
    const input = UndoOrderInput.parse(raw);
    return this.tx(() => {
      this.checkOrderingRevision(input.expectedRevision);
      const row = this.statement("SELECT undo FROM list_ordering WHERE singleton = 1").get() as { undo: string | null };
      const undo = row.undo ? JSON.parse(row.undo) as { token: string; groups: OrderedGroup[]; task: { id: string; project: string | null; scheduledDate: string | null; scheduledAt: string | null } | null } : null;
      if (!undo || undo.token !== input.token) throw TodoCueError.invalidState("任务列表已改变，无法撤销这次移动");
      if (undo.task) {
        const { id, ...patch } = undo.task;
        this.updateTask(id, patch);
      }
      this.statement("UPDATE list_ordering SET groups = ?, revision = revision + 1, undo = NULL WHERE singleton = 1").run(JSON.stringify(undo.groups));
      this.queueEvent({ type: "task.updated", id: undo.task?.id ?? null });
      return { ordering: this.ordering() };
    });
  }

  // ---------------------------------------------------------------------
  // Ordering / today / next
  // ---------------------------------------------------------------------

  private planKey(t: Task): string | null {
    const date = this.planDate(t);
    if (date === null) return null;
    return t.scheduledAt ? `${date}|0|${t.scheduledAt}` : `${date}|1`;
  }

  private dueKey(t: Task): string | null {
    if (t.dueAt) return t.dueAt;
    if (t.dueDate) return `${t.dueDate}T99`; // date-level due sorts after instants on the same day
    return null;
  }

  private isOverdue(t: Task, nowIso: string, today: string): boolean {
    if (t.dueAt) return t.dueAt < nowIso;
    if (t.dueDate) return compareDates(t.dueDate, today) < 0;
    return false;
  }

  private isDueToday(t: Task, today: string): boolean {
    if (t.dueAt) return localDateOf(t.dueAt, t.timezone) === today;
    if (t.dueDate) return t.dueDate === today;
    return false;
  }

  private scheduledReached(t: Task, nowIso: string, today: string): boolean {
    if (t.scheduledAt) return t.scheduledAt <= nowIso;
    if (t.scheduledDate) return compareDates(t.scheduledDate, today) <= 0;
    return false;
  }

  private scheduledInFuture(t: Task, nowIso: string, today: string): boolean {
    if (t.scheduledAt) return t.scheduledAt > nowIso;
    if (t.scheduledDate) return compareDates(t.scheduledDate, today) > 0;
    return false;
  }

  private groupOf(t: Task, nowIso: string, today: string): NextGroup {
    if (this.isOverdue(t, nowIso, today)) return "overdue";
    if (this.isDueToday(t, today)) return "due_today";
    if (this.scheduledReached(t, nowIso, today)) return "scheduled_reached";
    return "unscheduled";
  }

  private static groupRank: Record<NextGroup, number> = { overdue: 0, due_today: 1, scheduled_reached: 2, unscheduled: 3 };
  private static statusRank: Record<Task["status"], number> = { todo: 0, done: 1, skipped: 2, cancelled: 3 };

/** Everything the runtime order looks at, derived once per task instead of once per comparison. */
  private sortKey(t: Task, nowIso: string, today: string): SortKey {
    const future = t.status === "todo" && this.scheduledInFuture(t, nowIso, today);
    return {
      status: TaskEngine.statusRank[t.status],
      finished: t.status === "todo" ? "" : t.completedAt ?? t.updatedAt,
      future,
      futureDate: future ? this.planDate(t) ?? "" : "",
      group: t.status === "todo" ? TaskEngine.groupRank[this.groupOf(t, nowIso, today)] : 0,
      priority: priorityRank[t.priority],
      due: this.dueKey(t),
      plan: this.planKey(t),
      createdAt: t.createdAt,
      id: t.id,
    };
  }

  private static compareKeys(a: SortKey, b: SortKey): number {
    if (a.status !== b.status) return a.status - b.status;
    if (a.status !== 0) return b.finished.localeCompare(a.finished);
    // Future-scheduled tasks sort after everything currently actionable, by their plan date.
    if (a.future !== b.future) return a.future ? 1 : -1;
    if (a.future && a.futureDate !== b.futureDate) return a.futureDate < b.futureDate ? -1 : 1;
    if (a.group !== b.group) return a.group - b.group;
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.due !== b.due) {
      if (a.due === null) return 1;
      if (b.due === null) return -1;
      return a.due < b.due ? -1 : 1;
    }
    // Plans compare as a timeline: by day, then on the same day the tasks with a clock time first,
    // earliest first (a 07:00 run must not sit below a 16:30 meeting), then the date-only ones.
    if (a.plan !== b.plan) {
      if (a.plan === null) return 1;
      if (b.plan === null) return -1;
      return a.plan < b.plan ? -1 : 1;
    }
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id);
  }

  /** Sort items by their task in runtime order, computing each task's key once. */
  private sortByTask<Item>(items: Item[], task: (item: Item) => Task, now: Date, today: string, first?: (a: Item, b: Item) => number): Item[] {
    const nowIso = toUtcIso(now);
    const keys = new Map<Task, SortKey>();
    const key = (t: Task) => {
      let k = keys.get(t);
      if (!k) keys.set(t, k = this.sortKey(t, nowIso, today));
      return k;
    };
    return items.sort((a, b) => first?.(a, b) || TaskEngine.compareKeys(key(task(a)), key(task(b))));
  }

  private openTasks(): Task[] {
    const rows = this.statement("SELECT * FROM tasks WHERE status = 'todo'").all() as TaskRow[];
    return this.hydrateRows(rows);
  }

  todayView(): TodayResult {
    this.ensureSeriesInstances();
    return this.buildToday(this.openTasks(), this.now(), this.ordering());
  }

  private buildToday(tasks: Task[], now: Date, ordering: OrderingState): TodayResult {
    const nowIso = toUtcIso(now);
    const today = localDateOf(now, this.timezone);
    const items: TodayItem[] = [];
    for (const t of tasks) {
      const reasons: TodayReason[] = [];
      if (this.isOverdue(t, nowIso, today)) reasons.push("overdue");
      else if (this.isDueToday(t, today)) reasons.push("due_today");
      const sd = t.scheduledDate ?? (t.scheduledAt ? localDateOf(t.scheduledAt, t.timezone) : null);
      if (sd === today) reasons.push("scheduled_today");
      else if (sd && compareDates(sd, today) < 0) reasons.push("carried_over");
      if (reasons.length === 0) continue;
      const section = reasons.includes("overdue") ? "overdue" : reasons.includes("due_today") ? "must" : "scheduled";
      items.push({ task: t, reasons, section });
    }
    const sectionRank = { overdue: 0, must: 1, scheduled: 2 } as const;
    this.sortByTask(items, (item) => item.task, now, today, (a, b) => sectionRank[a.section] - sectionRank[b.section]);
    const ordered = this.orderTasks(items.map(i => i.task), "today", ordering);
    const positions = new Map(ordered.map((t, i) => [t.id, i]));
    items.sort((a, b) => positions.get(a.task.id)! - positions.get(b.task.id)!);
    const completedRows = this.statement("SELECT * FROM tasks WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at DESC")
      .all(startOfLocalDay(today, this.timezone), endOfLocalDay(today, this.timezone)) as TaskRow[];
    const completed = this.hydrateRows(completedRows);
    return { date: today, timezone: this.timezone, now: nowIso, remaining: items.length, items, completed };
  }

  nextView(): NextResult {
    this.ensureSeriesInstances();
    const now = this.now();
    const tasks = this.openTasks();
    return this.buildNext(tasks, now, this.buildToday(tasks, now, this.ordering()));
  }

  private buildNext(tasks: Task[], now: Date, todayResult: TodayResult): NextResult {
    const nowIso = toUtcIso(now);
    const today = localDateOf(now, this.timezone);
    const candidates: NextCandidate[] = [];
    for (const t of tasks) {
      if (this.scheduledInFuture(t, nowIso, today)) continue;
      const group = this.groupOf(t, nowIso, today);
      candidates.push({ task: t, group, reason: this.describeReason(t, group, today) });
    }
    this.sortByTask(candidates, (item) => item.task, now, today);
    const todayIds = todayResult.items.map(i => i.task.id);
    const positions = new Map(todayIds.map((id, i) => [id, i]));
    candidates.sort((a, b) => (positions.get(a.task.id) ?? Number.MAX_SAFE_INTEGER) - (positions.get(b.task.id) ?? Number.MAX_SAFE_INTEGER));
    return { now: nowIso, timezone: this.timezone, next: candidates[0] ?? null, candidates };
  }

  private describeReason(t: Task, group: NextGroup, today: string): string {
    const tz = t.timezone;
    switch (group) {
      case "overdue":
        return t.dueAt ? `已逾期，截止 ${formatLocal(t.dueAt, tz, "M月d日 HH:mm")}` : `已逾期，截止 ${humanDate(t.dueDate!, today)}`;
      case "due_today":
        return t.dueAt ? `今天 ${formatLocal(t.dueAt, tz, "HH:mm")} 截止` : "今天截止";
      case "scheduled_reached":
        if (t.scheduledAt) {
          const d = localDateOf(t.scheduledAt, tz);
          return d === today ? `计划 ${formatLocal(t.scheduledAt, tz, "HH:mm")} 开始` : `${humanDate(d, today)}的计划尚未完成`;
        }
        return t.scheduledDate === today ? "今天计划处理" : `${humanDate(t.scheduledDate!, today)}的计划尚未完成`;
      case "unscheduled":
        if (t.dueAt) return `截止 ${formatLocal(t.dueAt, tz, "M月d日 HH:mm")}，未安排时间`;
        if (t.dueDate) return `截止 ${humanDate(t.dueDate, today)}，未安排时间`;
        return "未安排时间";
    }
  }

  // ---------------------------------------------------------------------
  // Series
  // ---------------------------------------------------------------------

  private seriesRow(id: string): SeriesRow | undefined {
    return this.statement("SELECT * FROM series WHERE id = ?").get(id) as SeriesRow | undefined;
  }

  getSeries(id: string): Series {
    const row = this.seriesRow(id);
    if (!row) throw TodoCueError.notFound("series", id);
    return seriesFromRow(row);
  }

  listSeries(opts: { status?: Series["status"] } = {}): Series[] {
    const rows = (
      opts.status
        ? this.statement("SELECT * FROM series WHERE status = ? ORDER BY created_at").all(opts.status)
        : this.statement("SELECT * FROM series ORDER BY created_at").all()
    ) as SeriesRow[];
    return rows.map(seriesFromRow);
  }

  getSeriesTasks(seriesId: string): Task[] {
    const rows = this.statement("SELECT * FROM tasks WHERE series_id = ? ORDER BY occurrence_date ASC")
      .all(seriesId) as TaskRow[];
    return rows.map(this.hydrateTask);
  }

  private writeSeries(s: Series, insert: boolean): void {
    const r = seriesToRow(s);
    if (insert) {
      this.statement(
          `INSERT INTO series (id, title, notes, project, priority, estimate_minutes, rule_kind, weekdays, scheduled_time, reminder_time,
             timezone, start_date, end_date, status, stopped_at, generated_through, version, created_at, updated_at)
           VALUES (@id, @title, @notes, @project, @priority, @estimate_minutes, @rule_kind, @weekdays, @scheduled_time, @reminder_time,
             @timezone, @start_date, @end_date, @status, @stopped_at, @generated_through, @version, @created_at, @updated_at)`,
        )
        .run(r);
    } else {
      this.statement(
          `UPDATE series SET title=@title, notes=@notes, project=@project, priority=@priority, estimate_minutes=@estimate_minutes,
             rule_kind=@rule_kind, weekdays=@weekdays, scheduled_time=@scheduled_time, reminder_time=@reminder_time, timezone=@timezone,
             start_date=@start_date, end_date=@end_date, status=@status, stopped_at=@stopped_at, generated_through=@generated_through,
             version=@version, created_at=@created_at, updated_at=@updated_at WHERE id=@id`,
        )
        .run(r);
    }
  }

  createSeries(rawInput: CreateSeriesInput, opts: { origin?: string } = {}): { series: Series; tasks: Task[] } {
    const input = CreateSeriesInput.parse(rawInput);
    const tz = input.timezone ? assertTimezone(input.timezone) : this.timezone;
    if (input.endDate && input.startDate && compareDates(input.endDate, input.startDate) < 0) {
      throw TodoCueError.validation("endDate must not be before startDate");
    }
    const nowIso = this.nowIso();
    const series: Series = {
      id: newSeriesId(),
      title: input.title,
      notes: input.notes ?? null,
      project: emptyToNull(input.project),
      priority: input.priority ?? "none",
      estimateMinutes: input.estimateMinutes ?? null,
      rule: input.rule.kind === "weekly" ? { kind: "weekly", weekdays: [...new Set(input.rule.weekdays)].sort((a, b) => a - b) } : { kind: "daily" },
      scheduledTime: input.scheduledTime ?? null,
      reminderTime: input.reminderTime ?? null,
      timezone: tz,
      startDate: input.startDate ?? this.today(),
      endDate: input.endDate ?? null,
      status: "active",
      stoppedAt: null,
      generatedThrough: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return this.tx(() => {
      this.writeSeries(series, true);
      this.queueEvent({ type: "series.created", id: series.id });
      const tasks = this.generateInstances(series);
      this.stampOrigin(tasks.slice(0, 1), opts.origin);
      return { series: this.getSeries(series.id), tasks };
    });
  }

  stopSeries(id: string, opts: { expectedVersion?: number } = {}): { series: Series; cancelledTaskIds: string[] } {
    return this.tx(() => {
      const series = this.getSeries(id);
      this.checkVersion(series, opts.expectedVersion);
      if (series.status === "stopped") return { series, cancelledTaskIds: [] };
      const today = this.today();
      const draft: Series = { ...series, status: "stopped", stoppedAt: this.nowIso(), version: series.version + 1, updatedAt: this.nowIso() };
      this.writeSeries(draft, false);
      this.queueEvent({ type: "series.updated", id });
      // Cancel instances that have not started (occurrence after today); keep today's and history.
      const rows = this.statement("SELECT * FROM tasks WHERE series_id = ? AND status = 'todo' AND occurrence_date > ?")
        .all(id, today) as TaskRow[];
      const cancelled: string[] = [];
      for (const row of rows) {
        const t = this.hydrateTask(row);
        const c: Task = { ...t, status: "cancelled" };
        this.bump(c);
        this.writeTask(c);
        this.cancelPendingReminders(c.id);
        this.queueEvent({ type: "task.updated", id: c.id });
        cancelled.push(c.id);
      }
      return { series: draft, cancelledTaskIds: cancelled };
    });
  }

  /** Top up recurring instances for all active series. Returns number created. */
  ensureSeriesInstances(): number {
    const active = this.listSeries({ status: "active" });
    if (active.length === 0) return 0;
    const horizonEnd = addDays(this.today(), this.horizonDays);
    // A series whose end date is already generated is finished; skipping it keeps reads out of a write transaction.
    const needing = active.filter((s) => !s.generatedThrough || (compareDates(s.generatedThrough, horizonEnd) < 0
      && !(s.endDate && compareDates(s.generatedThrough, s.endDate) >= 0)));
    if (needing.length === 0) return 0;
    return this.tx(() => needing.reduce((n, s) => n + this.generateInstances(s).length, 0));
  }

  private matchesRule(series: Series, date: string): boolean {
    if (series.rule.kind === "daily") return true;
    return series.rule.weekdays.includes(weekdayOf(date));
  }

  private generateInstances(series: Series): Task[] {
    const today = this.today();
    const nowIso = this.nowIso();
    let from = series.generatedThrough ? addDays(series.generatedThrough, 1) : series.startDate;
    if (compareDates(from, today) < 0) from = today;
    let to = addDays(today, this.horizonDays);
    if (series.endDate && compareDates(series.endDate, to) < 0) to = series.endDate;
    const created: Task[] = [];
    if (compareDates(from, to) > 0) {
      if (!series.generatedThrough || compareDates(series.generatedThrough, to) < 0) {
        this.statement("UPDATE series SET generated_through = ? WHERE id = ?").run(to, series.id);
      }
      return created;
    }
    const exists = this.statement("SELECT 1 FROM tasks WHERE series_id = ? AND occurrence_date = ?");
    for (let d = from; compareDates(d, to) <= 0; d = addDays(d, 1)) {
      if (!this.matchesRule(series, d)) continue;
      if (exists.get(series.id, d)) continue;
      const scheduledAt = series.scheduledTime ? localDateTimeToUtc(d, series.scheduledTime, series.timezone) : null;
      let reminderAt = series.reminderTime ? localDateTimeToUtc(d, series.reminderTime, series.timezone) : null;
      // Do not create reminders that are already in the past at generation time.
      if (reminderAt && reminderAt <= nowIso) reminderAt = null;
      const task: Task = {
        attachments: [],
        id: newTaskId(),
        title: series.title,
        notes: series.notes,
        project: series.project,
        priority: series.priority,
        estimateMinutes: series.estimateMinutes,
        scheduledDate: scheduledAt ? null : d,
        scheduledAt,
        dueDate: null,
        dueAt: null,
        reminderAt,
        timezone: series.timezone,
        status: "todo",
        completedAt: null,
        seriesId: series.id,
        occurrenceDate: d,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.insertTask(task);
      this.queueEvent({ type: "task.created", id: task.id, related: { seriesId: series.id } });
      this.syncReminder(task);
      created.push(task);
    }
    this.statement("UPDATE series SET generated_through = ? WHERE id = ?").run(to, series.id);
    return created;
  }

  // ---------------------------------------------------------------------
  // Reminders
  // ---------------------------------------------------------------------

  private pendingReminderFor(taskId: string): ReminderRow | undefined {
    return this.statement("SELECT * FROM reminders WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get(taskId) as ReminderRow | undefined;
  }

  private cancelPendingReminders(taskId: string): void {
    const nowIso = this.nowIso();
    const res = this.statement("UPDATE reminders SET status = 'cancelled', updated_at = ? WHERE task_id = ? AND status = 'pending'")
      .run(nowIso, taskId);
    if (res.changes > 0) this.queueEvent({ type: "reminder.updated", id: null, related: { taskId } });
  }

  /** Make the reminders table agree with task.reminderAt / task.status. */
  private syncReminder(task: Task): void {
    const pending = this.pendingReminderFor(task.id);
    if (task.status !== "todo" || !task.reminderAt) {
      if (pending) this.cancelPendingReminders(task.id);
      return;
    }
    if (pending && pending.fire_at === task.reminderAt) return;
    if (pending) this.cancelPendingReminders(task.id);
    // Editing an unrelated field must not re-arm a reminder that was already handled: without
    // this, any updateTask after delivery inserts a fresh pending row for the past fire time and
    // the scheduler announces it again as a "missed" reminder. A reminder time that actually
    // changes yields a different fire_at and is not affected.
    const handled = this.statement("SELECT 1 FROM reminders WHERE task_id = ? AND fire_at = ? AND status IN ('submitted', 'missed', 'failed') LIMIT 1")
      .get(task.id, task.reminderAt);
    if (handled) return;
    const nowIso = this.nowIso();
    const id = newReminderId();
    this.statement(
        `INSERT INTO reminders (id, task_id, fire_at, status, attempts, last_error, submitted_at, channel, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(id, task.id, task.reminderAt, nowIso, nowIso);
    this.queueEvent({ type: "reminder.updated", id, related: { taskId: task.id } });
  }

  listReminders(rawQuery: ListRemindersQuery = {}): Reminder[] {
    const q = ListRemindersQuery.parse(rawQuery);
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.status !== undefined) {
      const statuses = Array.isArray(q.status) ? q.status : [q.status];
      where.push(`status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    }
    if (q.taskId) {
      where.push("task_id = ?");
      params.push(q.taskId);
    }
    const sql = `SELECT * FROM reminders ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY fire_at ASC LIMIT ?`;
    params.push(q.limit ?? 200);
    return (this.statement(sql).all(...params) as ReminderRow[]).map(reminderFromRow);
  }

  unhandledReminders(): DesktopReminderRef[] {
    return this.statement(`
      SELECT r.id, r.task_id AS taskId, r.fire_at AS fireAt FROM tasks t JOIN reminders r
        ON r.task_id = t.id AND r.fire_at = t.reminder_at
      WHERE t.status = 'todo' AND r.status != 'cancelled' AND r.fire_at <= ?
        AND (r.cue_emitted_at IS NOT NULL OR r.status IN ('submitted', 'missed', 'failed'))
      ORDER BY t.priority = 'high' DESC, r.fire_at DESC, r.rowid DESC
    `).all(this.nowIso()) as DesktopReminderRef[];
  }

  nextReminderAtMs(): number {
    const pending = this.statement(
      "SELECT fire_at, next_attempt_at FROM reminders WHERE status = 'pending' ORDER BY fire_at",
    ).iterate() as Iterable<Pick<ReminderRow, "fire_at" | "next_attempt_at">>;
    let next = Infinity;
    for (const row of pending) {
      const fire = Date.parse(row.fire_at);
      if (fire >= next) break;
      if (!row.next_attempt_at) return fire;
      next = Math.min(next, Math.max(fire, Date.parse(row.next_attempt_at)));
    }
    return next;
  }

  /** Pending reminders whose time has come (and whose retry backoff, if any, elapsed). */
  dueReminders(): Reminder[] {
    const nowIso = this.nowIso();
    const rows = this.statement(
        `SELECT * FROM reminders WHERE status = 'pending' AND fire_at <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY fire_at ASC`,
      )
      .all(nowIso, nowIso) as ReminderRow[];
    return rows.map(reminderFromRow);
  }

  /** Independent of system notification authorization/retries, delivered once per persisted reminder. */
  emitReminderCue(ids: string[], late: boolean): void {
    this.tx(() => {
      const pending: { id: string; task_id: string; fire_at: string }[] = [];
      for (const id of ids) {
        const row = this.statement(`SELECT r.id, r.task_id, r.fire_at FROM reminders r JOIN tasks t ON t.id = r.task_id
          WHERE r.id = ? AND r.cue_emitted_at IS NULL AND r.status = 'pending'
            AND t.status = 'todo' AND t.reminder_at = r.fire_at`).get(id) as { id: string; task_id: string; fire_at: string } | undefined;
        if (!row) continue;
        this.statement("UPDATE reminders SET cue_emitted_at = ? WHERE id = ?").run(this.nowIso(), id);
        pending.push(row);
      }
      if (pending.length) this.queueEvent({ type: "reminder.fired", id: pending[0]!.id,
        related: { taskId: pending[0]!.task_id, count: String(pending.length), late: String(late), fireAt: pending[0]!.fire_at } });
    });
  }

  markReminderSubmitted(id: string, channel: string, status: "submitted" | "missed" = "submitted"): void {
    const nowIso = this.nowIso();
    const row = this.statement("SELECT task_id FROM reminders WHERE id = ?").get(id) as { task_id: string } | undefined;
    // Only a still-pending row is updated: when the task was completed or edited while the
    // notification was being handed over, the row is already cancelled and must stay that way.
    const res = this.statement(
        "UPDATE reminders SET status = ?, channel = ?, submitted_at = ?, attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(status, channel, nowIso, nowIso, id);
    if (res.changes > 0) this.emit("reminder.updated", id, row ? { taskId: row.task_id } : undefined);
  }

  /**
   * Records a failed delivery. With `retryInMs` the reminder stays pending and is tried again after
   * that delay; it becomes terminally `failed` when `maxAttempts` or `giveUpAt` is reached, or when
   * no retry is requested.
   */
  markReminderFailed(id: string, error: string, opts: { retryInMs?: number; maxAttempts?: number; giveUpAt?: string } = {}): void {
    const nowIso = this.nowIso();
    const row = this.statement("SELECT task_id, attempts, status FROM reminders WHERE id = ?").get(id) as
      | { task_id: string; attempts: number; status: string }
      | undefined;
    if (!row || row.status !== "pending") return;
    const attempts = row.attempts + 1;
    const exhausted = opts.maxAttempts !== undefined && attempts >= opts.maxAttempts;
    const expired = opts.giveUpAt !== undefined && nowIso >= opts.giveUpAt;
    if (exhausted || expired || opts.retryInMs === undefined) {
      // A terminal failure also ends the scheduler's delivery state: a later re-queue starts fresh.
      this.statement(`UPDATE reminders SET status = 'failed', attempts = ?, last_error = ?, next_attempt_at = NULL, updated_at = ?,
        ${RESET_REMINDER_DELIVERY} WHERE id = ?`).run(attempts, error, nowIso, id);
    } else {
      const next = toUtcIso(new Date(this.now().getTime() + opts.retryInMs));
      this.statement("UPDATE reminders SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?")
        .run(attempts, error, next, nowIso, id);
    }
    this.emit("reminder.updated", id, { taskId: row.task_id });
  }

  /**
   * Puts recently failed reminders back in the queue (startup, wake, notification permission
   * granted). Only rows whose task is still open with the same reminder time qualify, and only
   * within `windowMs` of the fire time so an old backlog is not announced days later.
   */
  requeueFailedReminders(windowMs: number): number {
    const nowIso = this.nowIso();
    const since = toUtcIso(new Date(this.now().getTime() - windowMs));
    const res = this.statement(
        `UPDATE reminders SET status = 'pending', next_attempt_at = NULL, updated_at = ?
         WHERE status = 'failed' AND fire_at >= ?
           AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = reminders.task_id AND t.status = 'todo' AND t.reminder_at = reminders.fire_at)`,
      )
      .run(nowIso, since);
    if (res.changes > 0) this.emit("reminder.updated", null);
    return res.changes;
  }

  /** What `doctor` needs to tell whether reminders are actually getting out. */
  reminderDiagnostics(overdueAfterMs = 120_000, recentWindowMs = 24 * 3_600_000): {
    overduePending: number;
    retrying: number;
    /** Failures newer than `recentWindowMs`: the ones a re-send can still help. Older ones are history. */
    recentFailed: number;
    lastError: { message: string; at: string } | null;
  } {
    const recentSince = toUtcIso(new Date(this.now().getTime() - recentWindowMs));
    const recentFailed = this.statement("SELECT COUNT(*) AS n FROM reminders WHERE status = 'failed' AND fire_at >= ?").get(recentSince) as { n: number };
    const cutoff = toUtcIso(new Date(this.now().getTime() - overdueAfterMs));
    const overdue = this.statement("SELECT COUNT(*) AS n FROM reminders WHERE status = 'pending' AND fire_at <= ? AND deferred = 0")
      .get(cutoff) as { n: number };
    const retrying = this.statement("SELECT COUNT(*) AS n FROM reminders WHERE status = 'pending' AND last_error IS NOT NULL").get() as { n: number };
    const last = this.statement("SELECT last_error, updated_at FROM reminders WHERE last_error IS NOT NULL AND status IN ('pending', 'failed') ORDER BY updated_at DESC LIMIT 1")
      .get() as { last_error: string; updated_at: string } | undefined;
    return { overduePending: overdue.n, retrying: retrying.n, recentFailed: recentFailed.n, lastError: last ? { message: last.last_error, at: last.updated_at } : null };
  }

  /** Task rows for a set of reminders, used by the scheduler to build notification text. */
  tasksById(ids: string[]): Map<string, Task> {
    const map = new Map<string, Task>();
    if (ids.length === 0) return map;
    const rows = this.statement(`SELECT * FROM tasks WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as TaskRow[];
    for (const r of rows) map.set(r.id, this.hydrateTask(r));
    return map;
  }

  // ---------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------

  idempotencyGet(key: string): { requestHash: string; statusCode: number; body: string } | null {
    const row = this.statement("SELECT request_hash, status_code, response_body FROM idempotency WHERE key = ?").get(key) as
      | { request_hash: string; status_code: number; response_body: string }
      | undefined;
    return row ? { requestHash: row.request_hash, statusCode: row.status_code, body: row.response_body } : null;
  }

  idempotencyPut(key: string, requestHash: string, statusCode: number, body: string): void {
    this.statement(
        "INSERT OR REPLACE INTO idempotency(key, request_hash, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(key, requestHash, statusCode, body, this.nowIso());
  }

  /**
   * Permanently removes tasks that have been in the Trash longer than `maxAgeMs` (default 7 days),
   * with their attachments, reminders and metadata. Existing backups are not touched.
   */
  purgeExpiredTrash(maxAgeMs = TRASH_RETENTION_MS): number {
    const cutoff = toUtcIso(new Date(this.now().getTime() - maxAgeMs));
    return this.tx(() => {
      const ids = (this.statement("SELECT id FROM trash_tasks WHERE deleted_at < ?").all(cutoff) as { id: string }[]).map((row) => row.id);
      for (const id of ids) {
        this.removeFromTrash(id);
        this.queueEvent({ type: "task.deleted", id });
      }
      return ids.length;
    });
  }

  /** Housekeeping for a long-running runtime: expired idempotency records and Trash. */
  maintain(): { idempotency: number; trash: number } {
    this.pruneActivity();
    return { idempotency: this.pruneIdempotency(), trash: this.purgeExpiredTrash() };
  }

  pruneIdempotency(maxAgeMs = 24 * 3600_000): number {
    const cutoff = toUtcIso(new Date(this.now().getTime() - maxAgeMs));
    return this.statement("DELETE FROM idempotency WHERE created_at < ?").run(cutoff).changes;
  }

  // ---------------------------------------------------------------------
  // Ops
  // ---------------------------------------------------------------------

  counts(): { tasks: number; todo: number; series: number; pendingReminders: number; failedReminders: number } {
    const one = (sql: string) => (this.statement(sql).get() as { n: number }).n;
    return {
      tasks: one("SELECT COUNT(*) n FROM tasks"),
      todo: one("SELECT COUNT(*) n FROM tasks WHERE status = 'todo'"),
      series: one("SELECT COUNT(*) n FROM series"),
      pendingReminders: one("SELECT COUNT(*) n FROM reminders WHERE status = 'pending'"),
      failedReminders: one("SELECT COUNT(*) n FROM reminders WHERE status = 'failed'"),
    };
  }

  exportBundle(): ExportBundle {
    const tasks = (this.statement("SELECT * FROM tasks ORDER BY created_at").all() as TaskRow[]).map(this.hydrateTask);
    const series = (this.statement("SELECT * FROM series ORDER BY created_at").all() as SeriesRow[]).map(seriesFromRow);
    const reminders = (this.statement("SELECT * FROM reminders ORDER BY created_at").all() as ReminderRow[]).map(reminderFromRow);
    const periodicOccurrences = (this.statement("SELECT data FROM periodic_occurrences ORDER BY scheduled_at").all() as { data: string }[]).map((row) => JSON.parse(row.data));
    return { format: "todocue-export", version: 1, exportedAt: this.nowIso(), timezone: this.timezone, tasks, series, reminders,
      ordering: this.ordering(), attachments: this.attachments.export(), periodicReminders: this.periodic.list(), periodicOccurrences };
  }

  projects(): string[] {
    const rows = this.statement("SELECT DISTINCT project FROM tasks WHERE project IS NOT NULL AND project <> '' ORDER BY project")
      .all() as { project: string }[];
    return rows.map((r) => r.project);
  }
}

function emptyToNull(v: string | null | undefined): string | null {
  if (v === undefined || v === null) return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function humanDate(date: string, today: string): string {
  if (date === today) return "今天";
  if (date === addDays(today, -1)) return "昨天";
  if (date === addDays(today, 1)) return "明天";
  const [, m, d] = date.split("-");
  return `${Number(m)}月${Number(d)}日`;
}
