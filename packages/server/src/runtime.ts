import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { RUNTIME_VERSION, type ConnectionInfo } from "@todocue/shared";
import {
  HelperNotifier,
  Scheduler,
  TaskEngine,
  defaultHelperCandidates,
  newSecret,
  openDatabase,
  systemClock,
  type Clock,
  type NotificationSink,
} from "@todocue/engine";
import { buildApp } from "./app.js";
import { ensureHome, loadOrCreateToken, readJsonFile, resolveHome, resolvePort, runtimePaths, writeSecretJson, type RuntimePaths } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { packagedHelper } from "./bundle.js";
import { WindowsRuntimeHost } from "./windows-host.js";

export interface RuntimeOptions {
  home?: string;
  port?: number;
  host?: string;
  clock?: Clock;
  notifier?: NotificationSink;
  logger?: Logger;
  /** In-memory database (tests). */
  memory?: boolean;
  /** Scheduler tick interval override. */
  tickMs?: number;
  windowsHostPort?: number;
}

export interface RunningRuntime {
  app: FastifyInstance;
  engine: TaskEngine;
  scheduler: Scheduler;
  notifier: NotificationSink;
  paths: RuntimePaths;
  baseUrl: string;
  token: string;
  stop: () => Promise<void>;
}

/** Repo-relative helper build output, used in development before `todocue install`. */
export function repoHelperCandidate(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // packages/server/dist -> repo root
    const root = path.resolve(here, "..", "..", "..");
    const p = path.join(root, "apps", "macos", "build", "TodoCueNotifier.app", "Contents", "MacOS", "TodoCueNotifier");
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

export async function isRuntimeAlive(paths: RuntimePaths): Promise<ConnectionInfo | null> {
  const info = readJsonFile<ConnectionInfo & { windowsHostPid?: number }>(paths.connection);
  if (!info) return null;
  try {
    const res = await fetch(`${info.baseUrl}/v1/health`, { signal: AbortSignal.timeout(info.windowsHostPid ? 10_000 : 1500) });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: boolean; pid?: number };
    return body.ok ? { ...info, pid: body.pid ?? info.pid } : null;
  } catch {
    return null;
  }
}

export async function startRuntime(opts: RuntimeOptions = {}): Promise<RunningRuntime> {
  const hostPort = opts.windowsHostPort;
  if (hostPort !== undefined && (process.platform !== "win32" || process.env.TODOCUE_HOST_PID !== String(process.ppid) ||
      process.env.TODOCUE_HOST_PORT !== String(hostPort) || !Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535)) {
    throw new Error("Invalid Windows runtime host");
  }
  const paths = runtimePaths(resolveHome(opts.home));
  ensureHome(paths);
  const supervisor = hostPort ? new WindowsRuntimeHost(hostPort) : null;
  const logger = opts.logger ?? createLogger({ file: paths.logFile, stdout: !supervisor });

  if (!opts.memory) {
    const sameListener = supervisor && readJsonFile<ConnectionInfo>(paths.connection)?.baseUrl === supervisor.baseUrl;
    const alive = sameListener ? null : await isRuntimeAlive(paths);
    if (alive && alive.pid !== process.pid) {
      throw new Error(`TodoCue runtime already running (pid ${alive.pid}) at ${alive.baseUrl}`);
    }
  }

  const opened = openDatabase({
    path: opts.memory ? ":memory:" : paths.database,
    backupDir: paths.backups,
    log: (m) => logger.info(m),
  });
  const engine = new TaskEngine({ db: opened.db, clock: opts.clock ?? systemClock, timezone: process.env.TODOCUE_TZ });
  const sink =
    opts.notifier ??
    new HelperNotifier({
      home: paths.home,
      searchPaths: [packagedHelper() ?? "", ...defaultHelperCandidates(paths.home), repoHelperCandidate() ?? ""].filter(Boolean),
      log: (m) => logger.info(m),
    });
  const notifier = supervisor ? supervisor.track(sink) : sink;
  const scheduler = new Scheduler({ engine, notifier, tickMs: opts.tickMs, log: (m) => logger.info(m) });
  const token = opts.memory ? newSecret() : loadOrCreateToken(paths, newSecret);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port === 0 || (opts.memory && opts.port === undefined) ? 0 : resolvePort(opts.port);

  let baseUrl = "";
  const app = buildApp({
    engine,
    notifier,
    scheduler,
    token,
    logger,
    doctorInfo: () => ({ home: paths.home, databasePath: opened.path, schemaVersion: opened.schemaVersion, baseUrl }),
    extraChecks: () => [
      {
        name: process.platform === "win32" ? "windowsUserTask" : "launchAgent",
        ok: fs.existsSync(process.platform === "win32" ? path.join(paths.home, "windows-runtime.json") : paths.launchAgentPlist),
        level: fs.existsSync(process.platform === "win32" ? path.join(paths.home, "windows-runtime.json") : paths.launchAgentPlist) ? "ok" : "warn",
        detail: process.platform === "win32" ? "Windows user runtime; use todocue service status for live state" : fs.existsSync(paths.launchAgentPlist)
          ? `installed at ${paths.launchAgentPlist}`
          : "not installed; run `todocue service install` so reminders work without a terminal",
      },
    ],
  });

  if (supervisor) {
    baseUrl = supervisor.baseUrl;
    supervisor.observe(app.server, token);
    await app.listen({ path: supervisor.pipe });
  } else {
    await app.listen({ host, port });
    const address = app.server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    baseUrl = `http://${host}:${actualPort}`;
  }

  if (!opts.memory) {
    const info: ConnectionInfo = { baseUrl, token, pid: process.pid, startedAt: new Date().toISOString(), runtimeVersion: RUNTIME_VERSION };
    writeSecretJson(paths.connection, supervisor ? { ...info, windowsHostPid: process.ppid } : info);
    fs.writeFileSync(paths.pid, `${supervisor ? process.ppid : process.pid}\n`);
  }
  scheduler.start(); // also prunes idempotency records and expired Trash (Scheduler.maintain)
  logger.info(`TodoCue runtime ${RUNTIME_VERSION} listening on ${baseUrl} (pid ${process.pid}, home ${paths.home}, tz ${engine.timezone})`);
  engine.emit("runtime.started", String(process.pid));

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    scheduler.stop();
    await app.close();
    try {
      opened.db.close();
    } catch {
      /* ignore */
    }
    if (!opts.memory) {
      const info = readJsonFile<ConnectionInfo>(paths.connection);
      if (info?.pid === process.pid) {
        try {
          fs.unlinkSync(paths.connection);
        } catch {
          /* ignore */
        }
      }
      try {
        if (fs.readFileSync(paths.pid, "utf8").trim() === String(process.pid)) fs.unlinkSync(paths.pid);
      } catch {
        /* ignore */
      }
    }
    logger.info("runtime stopped");
  };

  const runtime = { app, engine, scheduler, notifier, paths, baseUrl, token, stop };
  supervisor?.serve(runtime);
  return runtime;
}
