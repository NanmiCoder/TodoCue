import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { FocusStore, getFocusState, type NotificationSink } from "@todocue/engine";
import type { ConnectionInfo } from "@todocue/shared";
import { readJsonFile, writeSecretJson } from "./config.js";
import type { RunningRuntime } from "./runtime.js";

const IDLE_MS = 60_000;
const STARTUP_MARGIN_MS = 30_000;

function plannerDeadline(home: string): number {
  let value: string;
  try {
    value = fs.readFileSync(path.join(home, "planner.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Infinity;
    throw error;
  }
  const { enabled, nextAt } = JSON.parse(value);
  if (enabled === false && nextAt === null) return Infinity;
  if (enabled !== true || !z.iso.datetime().safeParse(nextAt).success) return NaN;
  return Date.parse(nextAt);
}

export class WindowsRuntimeHost {
  readonly pipe = `\\\\.\\pipe\\todocue-${randomUUID()}`;
  readonly baseUrl: string;
  private lastActivity = Date.now();
  private operations = 0;
  private streams = 0;
  private sockets = 0;

  constructor(port: number) {
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  private async run<Result>(work: () => Promise<Result>): Promise<Result> {
    this.operations++;
    try {
      return await work();
    } finally {
      this.operations--;
      this.lastActivity = Date.now();
    }
  }

  track(sink: NotificationSink): NotificationSink {
    return {
      bindToastActions: sink.bindToastActions?.bind(sink),
      deliver: payload => this.run(() => sink.deliver(payload)),
      status: () => this.run(() => sink.status()),
      requestAuthorization: () => this.run(() => sink.requestAuthorization()),
      openSystemSettings: () => this.run(() => sink.openSystemSettings()),
    };
  }

  observe(server: Server, token: string): void {
    server.keepAliveTimeout = 3000;
    server.on("connection", socket => {
      this.sockets++;
      socket.once("close", () => { this.sockets--; });
    });
    server.prependListener("request", (request, response) => {
      const desktop = request.method === "GET" && request.url === "/v1/events" &&
        request.headers.authorization === `Bearer ${token}` && request.headers["x-todocue-desktop"] === "1";
      if (desktop) this.streams++;
      else this.operations++;
      response.once("close", () => {
        if (desktop) this.streams--;
        else this.operations--;
        this.lastActivity = Date.now();
      });
    });
  }

  wakeAt(runtime: RunningRuntime, connections: number, now = Date.now()): number | null {
    if (now - this.lastActivity < IDLE_MS || this.operations || connections !== this.streams || this.sockets !== this.streams) return null;
    const { scheduler, engine, paths } = runtime;
    const deadline = scheduler.nextTickAt;
    if (scheduler.isTicking || deadline === null) return null;
    try {
      if (getFocusState(paths.home) || Number.isFinite(new FocusStore(engine).wakeAt()) ||
          engine.periodic.list().some(rule => rule.enabled) || engine.reminderDiagnostics().recentFailed) return null;
      const wakeAt = Math.min(deadline, engine.nextReminderAtMs(), plannerDeadline(paths.home)) - STARTUP_MARGIN_MS;
      return Number.isSafeInteger(wakeAt) && wakeAt > now + IDLE_MS ? wakeAt : null;
    } catch {
      return null;
    }
  }

  prepareSleep(runtime: RunningRuntime, connections: number): number | null {
    const wakeAt = this.wakeAt(runtime, connections);
    if (!wakeAt) return null;
    const info = readJsonFile<ConnectionInfo>(runtime.paths.connection);
    if (info?.pid !== process.pid || info.baseUrl !== this.baseUrl || info.token !== runtime.token) return null;
    try {
      writeSecretJson(runtime.paths.connection, { ...info, pid: process.ppid, windowsSleeping: true });
      return wakeAt;
    } catch {
      return null;
    }
  }

  serve(runtime: RunningRuntime): void {
    const input = createInterface({ input: process.stdin });
    input.on("line", line => {
      const match = /^SLEEP (\d+)$/.exec(line);
      const wakeAt = match && this.prepareSleep(runtime, Number(match[1]));
      if (!wakeAt) {
        process.stdout.write("BUSY\n");
        return;
      }
      input.close();
      void runtime.stop().then(() => {
        process.stdout.write(`SLEEP ${wakeAt}\n`, () => process.exit(0));
      }).catch(() => process.exit(1));
    });
    process.stdout.write(`READY ${this.pipe}\n`);
  }
}
