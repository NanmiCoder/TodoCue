import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type SqliteDatabase = Database.Database;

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
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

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
