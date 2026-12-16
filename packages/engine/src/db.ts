import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type SqliteDatabase = Database.Database;
export type SqliteStatement = Database.Statement;

/**
 * Reuses prepared statements by SQL text instead of compiling them on every call.
 * A cached statement that is still being iterated (`busy`) is never handed out
 * twice: that caller gets a fresh, uncached statement instead. Callers must not
 * switch a cached statement's mode (pluck/raw/expand/safeIntegers).
 */
export function statementCache(db: SqliteDatabase, limit = 256): (source: string) => SqliteStatement {
  const cache = new Map<string, SqliteStatement>();
  return (source) => {
    const cached = cache.get(source);
    if (cached && !cached.busy) return cached;
    const statement = db.prepare(source);
    if (!cached) {
      if (cache.size >= limit) cache.delete(cache.keys().next().value!);
      cache.set(source, statement);
    }
    return statement;
  };
}

export interface Migration {
  version: number;
  name: string;
  up: (db: SqliteDatabase) => void;
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial",
    up(db) {
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE series (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          notes TEXT,
          project TEXT,
          priority TEXT NOT NULL DEFAULT 'none',
          estimate_minutes INTEGER,
          rule_kind TEXT NOT NULL,
          weekdays TEXT,
          scheduled_time TEXT,
          reminder_time TEXT,
          timezone TEXT NOT NULL,
          start_date TEXT NOT NULL,
          end_date TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          stopped_at TEXT,
          generated_through TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          notes TEXT,
          project TEXT,
          priority TEXT NOT NULL DEFAULT 'none',
          estimate_minutes INTEGER,
          scheduled_date TEXT,
          scheduled_at TEXT,
          due_date TEXT,
          due_at TEXT,
          reminder_at TEXT,
          timezone TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'todo',
          completed_at TEXT,
          series_id TEXT REFERENCES series(id),
          occurrence_date TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX tasks_status_idx ON tasks(status);
        CREATE INDEX tasks_scheduled_idx ON tasks(scheduled_date, scheduled_at);
        CREATE INDEX tasks_due_idx ON tasks(due_date, due_at);
        CREATE INDEX tasks_completed_idx ON tasks(completed_at);
        CREATE UNIQUE INDEX tasks_series_occurrence_idx ON tasks(series_id, occurrence_date) WHERE series_id IS NOT NULL;

        CREATE TABLE reminders (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          fire_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          submitted_at TEXT,
          channel TEXT,
          next_attempt_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX reminders_pending_idx ON reminders(status, fire_at);
        CREATE INDEX reminders_task_idx ON reminders(task_id);

        CREATE TABLE idempotency (
          key TEXT PRIMARY KEY,
          request_hash TEXT NOT NULL,
          status_code INTEGER NOT NULL,
          response_body TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    name: "task_attachments_and_reminder_cues",
    up(db) {
      db.exec(`
        CREATE TABLE attachments (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          media_type TEXT NOT NULL,
          size INTEGER NOT NULL CHECK(size >= 0 AND size <= 10485760),
          sha256 TEXT NOT NULL,
          content BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX attachments_task_idx ON attachments(task_id);
        ALTER TABLE reminders ADD COLUMN cue_emitted_at TEXT;
      `);
    },
  },
  {
    version: 3,
    name: "list_ordering",
    up(db) {
      db.exec(`
        CREATE TABLE list_ordering (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          revision INTEGER NOT NULL DEFAULT 0,
          groups TEXT NOT NULL DEFAULT '[]',
          undo TEXT
        );
        INSERT INTO list_ordering(singleton) VALUES (1);
        CREATE TRIGGER ordering_task_insert AFTER INSERT ON tasks BEGIN
          UPDATE list_ordering SET revision = revision + 1, undo = NULL;
        END;
        CREATE TRIGGER ordering_task_update AFTER UPDATE ON tasks BEGIN
          UPDATE list_ordering SET revision = revision + 1, undo = NULL;
        END;
        CREATE TRIGGER ordering_task_delete AFTER DELETE ON tasks BEGIN
          UPDATE list_ordering SET revision = revision + 1, undo = NULL;
        END;
      `);
    },
  },
  {
    version: 4,
    name: "periodic_reminders",
    up(db) {
      db.exec(`
        CREATE TABLE periodic_reminders (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE periodic_occurrences (
          id TEXT PRIMARY KEY,
          rule_id TEXT NOT NULL REFERENCES periodic_reminders(id) ON DELETE CASCADE,
          rule_version INTEGER NOT NULL,
          scheduled_at TEXT NOT NULL,
          data TEXT NOT NULL,
          UNIQUE(rule_id, rule_version, scheduled_at)
        );
        CREATE INDEX periodic_occurrences_rule_idx ON periodic_occurrences(rule_id);
      `);
    },
  },
  {
    version: 5,
    name: "task_trash",
    up(db) {
      db.exec(`
        CREATE TABLE trash_tasks AS SELECT *, '' AS deleted_at FROM tasks WHERE 0;
        CREATE UNIQUE INDEX trash_tasks_id ON trash_tasks(id);
        CREATE INDEX trash_tasks_date ON trash_tasks(deleted_at);
        CREATE TABLE trash_reminders AS SELECT * FROM reminders WHERE 0;
        CREATE UNIQUE INDEX trash_reminders_id ON trash_reminders(id);
        CREATE INDEX trash_reminders_task ON trash_reminders(task_id);
        CREATE TABLE trash_attachments AS SELECT * FROM attachments WHERE 0;
        CREATE UNIQUE INDEX trash_attachments_id ON trash_attachments(id);
        CREATE INDEX trash_attachments_task ON trash_attachments(task_id);
        CREATE TABLE IF NOT EXISTS task_workflows (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          context TEXT NOT NULL,
          wait_data TEXT
        );
        CREATE TABLE trash_workflows (
          task_id TEXT PRIMARY KEY REFERENCES trash_tasks(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          context TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 6,
    // These objects used to be created at runtime by the HTTP layer; IF NOT EXISTS keeps
    // databases that already have them valid.
    name: "workflow_wait_and_toast_actions",
    up(db) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS close_task_workflow_wait AFTER UPDATE OF status ON tasks
          WHEN NEW.status <> 'todo'
          BEGIN
            UPDATE task_workflows SET wait_data = NULL, version = version + 1
            WHERE task_id = NEW.id AND wait_data IS NOT NULL;
          END;
        CREATE TABLE IF NOT EXISTS toast_actions (
          kind TEXT NOT NULL, target TEXT NOT NULL, version INTEGER NOT NULL, reminder TEXT NOT NULL, round INTEGER,
          complete TEXT UNIQUE NOT NULL, snooze10 TEXT UNIQUE NOT NULL, snooze60 TEXT UNIQUE NOT NULL,
          issued INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (kind, target)
        );
      `);
    },
  },
  {
    version: 7,
    // Per-task checklists, focus time and planner deferrals move out of `settings` keys
    // (checklists.task.<id>, focus.spent:<id>, planner.deferrals.<id>, and their trash.* copies)
    // into tables that follow the task, like attachments and reminders do.
    name: "task_checklists_and_stats",
    up(db) {
      const twin = (prefix: "" | "trash_") => `
        CREATE TABLE ${prefix}task_checklists (
          task_id TEXT PRIMARY KEY REFERENCES ${prefix}tasks(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          items TEXT NOT NULL,
          subtask_ids TEXT NOT NULL
        );
        CREATE TABLE ${prefix}task_stats (
          task_id TEXT PRIMARY KEY REFERENCES ${prefix}tasks(id) ON DELETE CASCADE,
          focus_spent_ms INTEGER NOT NULL DEFAULT 0,
          planner_deferrals INTEGER NOT NULL DEFAULT 0
        );`;
      db.exec(twin("") + twin("trash_"));
      for (const [prefix, key] of [["", ""], ["trash_", "trash."]] as const) {
        const checklist = `${key}checklists.task.`;
        db.prepare(`INSERT INTO ${prefix}task_checklists (task_id, version, items, subtask_ids)
          SELECT substr(key, ${checklist.length + 1}), coalesce(json_extract(value, '$.version'), 0),
            json_extract(value, '$.items'), json_extract(value, '$.subtaskIds')
          FROM settings
          -- CASE, not AND: SQLite may evaluate json_type before json_valid, and json_type raises on bad JSON.
          WHERE key GLOB ? AND CASE WHEN json_valid(value)
            THEN json_type(value, '$.items') = 'array' AND json_type(value, '$.subtaskIds') = 'array' ELSE 0 END
            AND substr(key, ${checklist.length + 1}) IN (SELECT id FROM ${prefix}tasks)`).run(`${checklist}*`);
        const spent = `${key}focus.spent:`, deferrals = `${key}planner.deferrals.`;
        db.prepare(`INSERT INTO ${prefix}task_stats (task_id, focus_spent_ms, planner_deferrals)
          SELECT id,
            coalesce((SELECT max(0, CAST(value AS INTEGER)) FROM settings WHERE key = ? || id), 0),
            coalesce((SELECT max(0, CAST(value AS INTEGER)) FROM settings WHERE key = ? || id), 0)
          FROM ${prefix}tasks
          WHERE EXISTS (SELECT 1 FROM settings WHERE key IN (? || id, ? || id))`).run(spent, deferrals, spent, deferrals);
        for (const old of [checklist, spent, deferrals]) db.prepare("DELETE FROM settings WHERE key GLOB ?").run(`${old}*`);
      }
    },
  },
  {
    version: 8,
    // The scheduler's per-reminder delivery state (medium-priority preview, quiet-hours deferral,
    // high-priority follow-ups) moves from the `reminder.delivery` settings JSON onto the reminder rows.
    name: "reminder_delivery_columns",
    up(db) {
      for (const table of ["reminders", "trash_reminders"]) {
        db.exec(`
          ALTER TABLE ${table} ADD COLUMN previewed INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE ${table} ADD COLUMN deferred INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE ${table} ADD COLUMN follow_up_at TEXT;
          ALTER TABLE ${table} ADD COLUMN follow_up_round INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE ${table} ADD COLUMN follow_up_version INTEGER;
        `);
      }
      db.exec("CREATE INDEX reminders_follow_up_idx ON reminders(follow_up_at) WHERE follow_up_at IS NOT NULL");
      const raw = db.prepare("SELECT value FROM settings WHERE key = 'reminder.delivery'").pluck().get();
      let state: unknown = null;
      try {
        state = typeof raw === "string" ? JSON.parse(raw) : null;
      } catch {
        // Malformed state is dropped: at worst a preview or follow-up is shown once more.
      }
      if (state && typeof state === "object" && !Array.isArray(state)) {
        const update = db.prepare(`UPDATE reminders SET previewed = ?, deferred = ?, follow_up_at = ?, follow_up_round = ?,
          follow_up_version = ? WHERE id = ?`);
        const int = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;
        for (const [id, entry] of Object.entries(state as Record<string, unknown>)) {
          if (!entry || typeof entry !== "object") continue;
          const { previewed, deferred, followUp } = entry as { previewed?: unknown; deferred?: unknown; followUp?: { at?: unknown; round?: unknown; version?: unknown } };
          const follow = followUp && typeof followUp === "object" && int(followUp.at, 0) && int(followUp.round, 1) && int(followUp.version, 1)
            && followUp.at <= 8.64e15 ? followUp as { at: number; round: number; version: number } : null;
          if (previewed !== true && deferred !== true && !follow) continue;
          update.run(previewed === true ? 1 : 0, deferred === true ? 1 : 0, follow ? new Date(follow.at).toISOString() : null,
            follow?.round ?? 0, follow?.version ?? null, id);
        }
      }
      db.exec("DELETE FROM settings WHERE key = 'reminder.delivery'");
    },
  },
  {
    version: 9,
    name: "task_origins_and_activity",
    up(db) {
      // Who made a task (CLI or an MCP client) lives beside it, with a Trash twin like the other
      // per-task metadata; the activity log is an audit trail of their writes, not restored data.
      for (const prefix of ["", "trash_"]) db.exec(`
        CREATE TABLE ${prefix}task_origins (
          task_id TEXT PRIMARY KEY REFERENCES ${prefix}tasks(id) ON DELETE CASCADE,
          origin TEXT NOT NULL,
          created_at TEXT NOT NULL,
          -- 1 while an AI-created task waits for the person to keep it (see agent review).
          pending INTEGER NOT NULL DEFAULT 0
        );`);
      db.exec(`
        CREATE TABLE activity (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at TEXT NOT NULL,
          origin TEXT NOT NULL,
          action TEXT NOT NULL,
          task_id TEXT,
          title TEXT
        );
        CREATE INDEX activity_at ON activity(at);`);
    },
  },
];

export const CURRENT_SCHEMA_VERSION = migrations[migrations.length - 1]!.version;

export interface OpenOptions {
  /** File path or ":memory:". */
  path: string;
  /** Directory for pre-migration backups (ignored for in-memory). */
  backupDir?: string;
  log?: (msg: string) => void;
}

export interface OpenedDatabase {
  db: SqliteDatabase;
  path: string;
  schemaVersion: number;
  appliedMigrations: number[];
  backupPath: string | null;
}

export function ensureBackupDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(dir);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Unsafe backup directory");
}

export function openDatabase(opts: OpenOptions): OpenedDatabase {
  const isMemory = opts.path === ":memory:";
  if (!isMemory) fs.mkdirSync(path.dirname(opts.path), { recursive: true });
  const db = new Database(opts.path);
  try {
    return migrate(db, opts, isMemory);
  } catch (error) {
    // An open handle keeps the file locked on Windows: nothing could repair or replace it.
    db.close();
    throw error;
  }
}

function migrate(db: SqliteDatabase, opts: OpenOptions, isMemory: boolean): OpenedDatabase {
  // Wait for a lock before anything else, so every statement below (the journal switch included)
  // waits out a CLI call or a backup that briefly holds the file.
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[];
  const applied = new Set(rows.map((r) => r.version));
  if (rows.some(({ version }) => version > CURRENT_SCHEMA_VERSION)) {
    db.close();
    throw new Error("This database requires a newer version of TodoCue");
  }
  const pending = migrations.filter((m) => !applied.has(m.version));

  let backupPath: string | null = null;
  const appliedNow: number[] = [];
  if (pending.length > 0) {
    if (!isMemory && applied.size > 0) {
      // Existing database is about to change shape: take a consistent backup first.
      const dir = opts.backupDir ?? path.join(path.dirname(opts.path), "backups");
      ensureBackupDirectory(dir);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      backupPath = path.join(dir, `${path.basename(opts.path, ".sqlite")}-${stamp}-pre-v${pending[0]!.version}.sqlite`);
      db.prepare("VACUUM INTO ?").run(backupPath);
      fs.chmodSync(backupPath, 0o600);
      opts.log?.(`backup written to ${backupPath}`);
    }
    const runAll = db.transaction(() => {
      for (const m of pending) {
        m.up(db);
        db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(
          m.version,
          m.name,
          new Date().toISOString(),
        );
        appliedNow.push(m.version);
        opts.log?.(`applied migration v${m.version} ${m.name}`);
      }
    });
    runAll();
  }
  const version = (db.prepare("SELECT MAX(version) v FROM schema_migrations").get() as { v: number | null }).v ?? 0;
  return { db, path: opts.path, schemaVersion: version, appliedMigrations: appliedNow, backupPath };
}
