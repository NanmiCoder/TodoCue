import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ErrorCodes, TodoCueError } from "@todocue/shared";
import { ensureBackupDirectory } from "./db.js";
import type { TaskEngine } from "./engine.js";
import { restoreSnapshot } from "./restore.js";
import { WallClockTimer } from "./timer.js";

const backupName = /^todocue-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3}Z)-(?:(auto|manual|safety)-[a-f0-9-]{36}|pre-v\d+)\.sqlite$/;
const autoInterval = 24 * 60 * 60 * 1000;
const autoLimit = 7;

export interface LocalBackup {
  id: string;
  createdAt: string;
  kind: "auto" | "manual" | "safety" | "migration";
  size: number;
}

export class LocalProtection {
  private readonly session = randomUUID();
  private readonly dir: string | null;
  private operation: Promise<LocalBackup> | null = null;
  /** Wall-clock timer, so a machine that slept through the backup time catches up soon after waking. */
  private readonly timer = new WallClockTimer(() => this.engine.now().getTime(), () => void this.runAutomatic());
  private due = 0;
  private onFailure: (message: string) => void = () => {};
  private unsubscribe?: () => void;
  private autoError = false;

  constructor(private engine: TaskEngine, private delivering: () => boolean = () => false) {
    this.dir = engine.db.memory ? null : path.resolve(path.dirname(engine.db.name), "backups");
  }

  private directory(): string {
    if (!this.dir) throw TodoCueError.invalidState("Backups require a persistent database");
    try {
      ensureBackupDirectory(this.dir);
      return this.dir;
    } catch {
      throw new TodoCueError(ErrorCodes.UNAVAILABLE, "Cannot access the local backup folder");
    }
  }

  private inspect(dir: string, id: string): { backup: LocalBackup; identity: string } | null {
    const match = backupName.exec(id);
    if (!match) return null;
    const stat = fs.lstatSync(path.join(dir, id), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !stat.size) return null;
    const createdAt = `${match[1]}:${match[2]}:${match[3]}.${match[4]}`;
    if (!Number.isFinite(Date.parse(createdAt))) return null;
    return {
      backup: { id, createdAt, kind: (match[5] ?? "migration") as LocalBackup["kind"], size: stat.size },
      identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.birthtimeMs}`,
    };
  }

  private list(): LocalBackup[] {
    if (!this.dir) return [];
    const dir = this.directory();
    return fs.readdirSync(dir).map((id) => this.inspect(dir, id)?.backup).filter((item) => item !== undefined)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  private revision(): string {
    const db = this.engine.db;
    const local = db.prepare("SELECT total_changes()").pluck().get();
    return `${this.session}:${local}:${db.pragma("data_version", { simple: true })}`;
  }

  private focusActive(): boolean {
    return !!JSON.parse(this.engine.getSetting("focus.session") ?? "null")?.active;
  }

  status() {
    let backups: LocalBackup[] = [];
    let available = this.dir !== null;
    try { backups = this.list(); } catch { available = false; }
    return { revision: this.revision(), trash: this.engine.listTrash(), backups, available, autoError: this.autoError, focusActive: this.focusActive() };
  }

  private async save(kind: Exclude<LocalBackup["kind"], "migration">): Promise<LocalBackup> {
    const dir = this.directory();
    const createdAt = this.engine.nowIso();
    const id = `todocue-${createdAt.replace(/[:.]/g, "-")}-${kind}-${randomUUID()}.sqlite`;
    const temp = path.join(dir, `${id}.partial`);
    try {
      fs.closeSync(fs.openSync(temp, "wx", 0o600));
      await this.engine.db.backup(temp);
      this.directory();
      fs.renameSync(temp, path.join(dir, id));
      const saved = this.inspect(dir, id)?.backup;
      if (!saved) throw new Error("Incomplete backup");
      if (kind === "auto") {
        const older = this.list().filter((item) => item.kind === "auto" && item.id !== id);
        for (const backup of older.slice(autoLimit - 1)) fs.unlinkSync(path.join(dir, backup.id));
        this.autoError = false;
      }
      return saved;
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      throw new TodoCueError(ErrorCodes.UNAVAILABLE, "Failed to save a local backup");
    }
  }

  private async exclusive(action: () => Promise<LocalBackup>): Promise<LocalBackup> {
    if (this.operation) throw TodoCueError.invalidState("Backup or restore already in progress");
    this.operation = action();
    try { return await this.operation; } finally { this.operation = null; }
  }

  backup(): Promise<LocalBackup> {
    return this.exclusive(() => this.save("manual"));
  }

  restore(id: string, revision: string): Promise<LocalBackup> {
    return this.exclusive(async () => {
      let identity: string | undefined;
      const verify = () => {
        if (this.focusActive()) throw TodoCueError.invalidState("Finish the current focus session before restoring");
        if (this.delivering() || revision !== this.revision()) {
          throw TodoCueError.invalidState("Data changed or reminders are being delivered. Refresh and confirm again.");
        }
        const selected = this.inspect(this.directory(), id);
        if (!selected) throw TodoCueError.notFound("backup", id);
        if (identity && identity !== selected.identity) throw TodoCueError.invalidState("The selected backup has changed");
        identity = selected.identity;
      };
      verify();
      const safety = await this.save("safety");
      verify();
      restoreSnapshot(this.engine, path.join(this.directory(), id), verify);
      return safety;
    });
  }

  start(onFailure: (message: string) => void): void {
    if (!this.dir || this.unsubscribe) return;
    this.onFailure = onFailure;
    this.due = 0;
    try {
      const last = this.list().find((item) => item.kind === "auto");
      if (last) this.due = Math.min(Date.parse(last.createdAt), this.engine.now().getTime()) + autoInterval;
    } catch { this.autoError = true; }
    const schedule = () => this.scheduleAutomatic();
    this.unsubscribe = this.engine.onEvent(({ type }) => {
      if (type !== "runtime.started" && type !== "day.changed") schedule();
    });
    if (this.engine.db.prepare(`SELECT 1 FROM tasks UNION ALL SELECT 1 FROM trash_tasks
      UNION ALL SELECT 1 FROM periodic_reminders UNION ALL SELECT 1 FROM series LIMIT 1`).get()) schedule();
  }

  /** Arms the next automatic backup unless one is already armed; never sooner than 5 s from now. */
  private scheduleAutomatic(): void {
    if (this.timer.pending || !this.unsubscribe) return;
    const now = this.engine.now().getTime();
    this.timer.at(now + Math.max(5_000, this.due - now));
  }

  private async runAutomatic(): Promise<void> {
    this.due = this.engine.now().getTime() + autoInterval;
    try {
      await this.exclusive(() => this.save("auto"));
    } catch {
      this.autoError = true;
      this.onFailure("Automatic backup deferred; retrying in one hour");
      this.due = this.engine.now().getTime() + 3_600_000;
      this.timer.cancel();
      this.scheduleAutomatic();
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.timer.cancel();
    await this.operation?.catch(() => {});
  }
}
