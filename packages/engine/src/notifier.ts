import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { NotificationAuthorization } from "@todocue/shared";

const execFileP = promisify(execFile);

export interface NotificationPayload {
  /** Stable identifier; re-delivery with the same id replaces the previous notification. */
  id: string;
  title: string;
  body?: string;
  subtitle?: string;
  taskId?: string;
  taskVersion?: number;
  reminderId?: string;
  periodicId?: string;
  occurrenceId?: string;
  round?: number;
  sound?: boolean;
  thread?: string;
  language?: string;
  english?: { title?: string; subtitle?: string; body?: string };
}

export interface NotifierStatus {
  available: boolean;
  path: string | null;
  authorization: NotificationAuthorization;
  detail: string | null;
  /**
   * True when notification permission needs to be changed in system settings: macOS
   * has recorded a decision, or Windows app notifications have been disabled.
   */
  needsSystemSettings?: boolean;
  /** macOS alert style reported by the helper ("none" | "banner" | "alert"). */
  alertStyle?: string | null;
  /** False when a notification would be accepted but not shown to the user. Undefined = unknown. */
  visible?: boolean;
  /** True when the helper is missing and only the osascript fallback is available. */
  degraded?: boolean;
  /** Windows: the toast AppUserModelID is registered. */
  registered?: boolean;
}

export interface OpenSettingsResult {
  ok: boolean;
  url: string | null;
}

export interface ToastActionGrant {
  tickets: Record<"complete" | "snooze10" | "snooze60", string>;
  revoke(): void;
}

export type ToastActionIssuer = (payload: NotificationPayload) => ToastActionGrant | undefined;

export interface NotificationSink {
  bindToastActions?(home: string, issue: ToastActionIssuer): void;
  /** Returns the channel used (e.g. "helper", "osascript"). Throws on failure. */
  deliver(payload: NotificationPayload): Promise<string>;
  status(): Promise<NotifierStatus>;
  /**
   * Asks macOS to prompt. This only has an effect the first time; once a decision exists
   * the result carries `needsSystemSettings` instead.
   */
  requestAuthorization(): Promise<NotifierStatus>;
  /** Opens System Settings › Notifications so the user can enable the helper by hand. */
  openSystemSettings(): Promise<OpenSettingsResult>;
}

/** In-memory sink for tests. */
export class MemoryNotifier implements NotificationSink {
  delivered: NotificationPayload[] = [];
  failNext: string | null = null;
  /** Fails every delivery until cleared, for tests that need a sustained outage. */
  failing: string | null = null;
  authorization: NotificationAuthorization = "authorized";
  /** Set by tests to simulate macOS refusing to prompt again. */
  needsSystemSettings = false;
  /** Number of times `openSystemSettings()` was called. */
  settingsOpened = 0;
  async deliver(payload: NotificationPayload): Promise<string> {
    if (this.failing) throw new Error(this.failing);
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw new Error(err);
    }
    this.delivered.push(payload);
    return "memory";
  }
  async status(): Promise<NotifierStatus> {
    return { available: true, path: null, authorization: this.authorization, detail: null };
  }
  async requestAuthorization(): Promise<NotifierStatus> {
    return { ...(await this.status()), needsSystemSettings: this.needsSystemSettings };
  }
  async openSystemSettings(): Promise<OpenSettingsResult> {
    this.settingsOpened += 1;
    return { ok: true, url: null };
  }
}

export interface HelperNotifierOptions {
  /** Explicit helper executable path. */
  helperPath?: string;
  /** Executable prefix arguments, for a portable script helper in development/tests. */
  helperArgs?: string[];
  /** Originating data directory for Windows notification click-through. */
  home?: string;
  /** Extra candidate locations (e.g. repo build dir). */
  searchPaths?: string[];
  /** Fall back to `osascript display notification` when the helper is unavailable. */
  allowOsascriptFallback?: boolean;
  log?: (msg: string) => void;
}

export function defaultHelperCandidates(home: string): string[] {
  if (process.platform === "win32") return [path.join(home, "bin", "TodoCueNotifier.exe")];
  const rel = "TodoCueNotifier.app/Contents/MacOS/TodoCueNotifier";
  return [
    path.join(home, "bin", rel),
    path.join(os.homedir(), "Applications", rel),
    path.join("/Applications", rel),
  ];
}

async function windowsLanguage(home: string | undefined): Promise<string | undefined> {
  if (!home) return undefined;
  try {
    const raw = await fs.promises.readFile(path.join(home, "desktop-preview-settings.json"), "utf8");
    const language = JSON.parse(raw)?.language;
    return language === "zh-CN" || language === "en" ? language : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Delivers notifications through the Swift helper app (UNUserNotificationCenter),
 * with an optional osascript fallback so reminders still surface when the helper
 * is not installed.
 */
export class HelperNotifier implements NotificationSink {
  private readonly opts: HelperNotifierOptions;
  private issueToastActions?: ToastActionIssuer;
  constructor(opts: HelperNotifierOptions = {}) {
    this.opts = opts;
  }

  bindToastActions(home: string, issue: ToastActionIssuer): void {
    this.issueToastActions = home && this.opts.home && path.resolve(home).toLowerCase() === path.resolve(this.opts.home).toLowerCase()
      ? issue : undefined;
  }

  resolveHelper(): string | null {
    const candidates = [
      process.env.TODOCUE_NOTIFIER,
      this.opts.helperPath,
      ...(this.opts.searchPaths ?? []),
    ].filter((p): p is string => !!p);
    for (const c of candidates) {
      try {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  private async runHelper(args: string[], timeoutMs = 15_000, grant?: ToastActionGrant): Promise<Record<string, unknown>> {
    const helper = this.resolveHelper();
    if (!helper) throw new Error("NOTIFIER_UNAVAILABLE: TodoCueNotifier helper not found");
    // The helper is relaunched by the system without arguments when a notification is clicked, so
    // it records the originating data directory at delivery time (macOS userInfo, Windows launch URL).
    const homeArgs = this.opts.home && args[0] === "deliver" ? ["--home", this.opts.home] : process.platform === "win32" && this.opts.home ? ["--home", this.opts.home] : [];
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "TODOCUE_TOAST_TICKETS") delete env[key];
    }
    if (grant) env.TODOCUE_TOAST_TICKETS = JSON.stringify(grant.tickets);
    const { stdout } = await execFileP(helper, [...(this.opts.helperArgs ?? []), ...args, ...homeArgs], { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }).catch((e: unknown) => {
      const err = e as { stdout?: string; stderr?: string; message: string };
      // The helper prints a JSON line even on failure; surface it.
      const line = (err.stdout ?? "").trim().split("\n").pop();
      if (line) {
        try {
          const parsed = JSON.parse(line) as { error?: string };
          throw new Error(parsed.error ?? err.message);
        } catch (inner) {
          if (inner instanceof Error && inner.message !== err.message && !(inner instanceof SyntaxError)) throw inner;
        }
      }
      throw new Error(`helper failed: ${err.stderr?.trim() || err.message}`);
    });
    const line = stdout.trim().split("\n").pop() ?? "";
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (grant) throw new Error("helper returned invalid output");
      throw new Error(`helper returned invalid output: ${line.slice(0, 200)}`);
    }
  }

  async deliver(payload: NotificationPayload): Promise<string> {
    const helper = this.resolveHelper();
    if (helper) {
      const windows = process.platform === "win32";
      const language = windows ? payload.language?.trim() || await windowsLanguage(this.opts.home ?? process.env.TODOCUE_HOME) : undefined;
      const primary = language?.split(/[-_]/)[0]?.toLowerCase();
      const args = ["deliver", "--id", payload.id];
      for (const field of ["title", "body", "subtitle"] as const) {
        const english = windows ? payload.english?.[field] : undefined;
        const value = primary === "en" ? english ?? payload[field] : payload[field];
        if (value || field === "title") args.push(`--${field}`, value ?? "");
        if (primary !== "en" && primary !== "zh" && english !== undefined) args.push(`--${field}-en`, english);
      }
      if (payload.taskId) args.push("--task-id", payload.taskId);
      if (payload.periodicId) args.push("--periodic-id", payload.periodicId);
      if (payload.occurrenceId) args.push("--occurrence-id", payload.occurrenceId);
      if (payload.round !== undefined) args.push("--round", String(payload.round));
      if (payload.thread) args.push("--thread", payload.thread);
      if (language) args.push("--language", language);
      if (payload.sound !== false) args.push("--sound");
      let grant: ToastActionGrant | undefined;
      if (windows && (payload.taskId || payload.periodicId)) {
        try {
          grant = this.issueToastActions?.(payload);
        } catch {
          this.opts.log?.("Toast actions unavailable; delivering a read-only notification");
        }
      }
      try {
        const res = await this.runHelper(args, 15_000, grant);
        if (res.ok !== true) throw new Error(String(res.error ?? "helper reported failure"));
        if (grant && res.channel !== "windows-toast") return "helper";
        if (res.actions === true) grant = undefined;
        return typeof res.channel === "string" ? res.channel : "helper";
      } catch (error) {
        if (!grant) throw error;
        throw new Error((error as Error).message.replace(/[0-9a-f]{64}/gi, "[redacted]"));
      } finally {
        grant?.revoke();
      }
    }
    if (this.opts.allowOsascriptFallback ?? process.platform === "darwin") {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const script = `display notification "${esc(payload.body ?? "")}" with title "${esc(payload.title)}"${
        payload.subtitle ? ` subtitle "${esc(payload.subtitle)}"` : ""
      }`;
      await execFileP("/usr/bin/osascript", ["-e", script], { timeout: 10_000 });
      this.opts.log?.("delivered via osascript fallback (helper not installed)");
      return "osascript";
    }
    throw new Error("NOTIFIER_UNAVAILABLE: TodoCueNotifier helper not found");
  }

  async status(): Promise<NotifierStatus> {
    const helper = this.resolveHelper();
    if (!helper) {
      return {
        available: false,
        path: null,
        authorization: "unknown",
        degraded: this.opts.allowOsascriptFallback ?? process.platform === "darwin",
        detail: (this.opts.allowOsascriptFallback ?? process.platform === "darwin")
          ? "helper not installed; reminders fall back to osascript notifications (no click-through)"
          : "helper not installed",
      };
    }
    try {
      const res = await this.runHelper(["status"], 10_000);
      return { available: true, path: helper, ...statusFields(res) };
    } catch (e) {
      return { available: false, path: helper, authorization: "unknown", detail: (e as Error).message };
    }
  }

  async requestAuthorization(): Promise<NotifierStatus> {
    const helper = this.resolveHelper();
    if (!helper) return this.status();
    try {
      // The timeout stays generous: this is the one call that blocks on a human answering
      // the system prompt. Every other state returns immediately.
      const res = await this.runHelper(["request"], 120_000);
      return { available: true, path: helper, ...statusFields(res), needsSystemSettings: res.needsSystemSettings === true };
    } catch (e) {
      return { available: true, path: helper, authorization: "unknown", detail: (e as Error).message };
    }
  }

  async openSystemSettings(): Promise<OpenSettingsResult> {
    const helper = this.resolveHelper();
    if (!helper) return { ok: false, url: null };
    try {
      const res = await this.runHelper(["open-settings"], 10_000);
      return { ok: res.ok === true, url: typeof res.url === "string" ? res.url : null };
    } catch (e) {
      this.opts.log?.(`could not open notification settings: ${(e as Error).message}`);
      return { ok: false, url: null };
    }
  }
}

/** Fields every helper `status` / `request` reply carries; newer helpers add the visibility ones. */
function statusFields(res: Record<string, unknown>): Pick<NotifierStatus, "authorization" | "detail" | "alertStyle" | "visible" | "registered"> {
  const alertStyle = typeof res.alertStyle === "string" ? res.alertStyle : null;
  return {
    authorization: normalizeAuth(res.authorization),
    detail: typeof res.detail === "string" ? res.detail : alertStyle ? `alert style: ${alertStyle}` : null,
    alertStyle,
    ...(typeof res.visible === "boolean" ? { visible: res.visible } : {}),
    ...(typeof res.registered === "boolean" ? { registered: res.registered } : {}),
  };
}

function normalizeAuth(v: unknown): NotificationAuthorization {
  switch (v) {
    case "authorized":
    case "provisional":
    case "denied":
    case "notDetermined":
      return v;
    default:
      return "unknown";
  }
}
