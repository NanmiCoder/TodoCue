import fs from "node:fs";
import { get, type IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock, MemoryNotifier } from "@todocue/engine";
import { silentLogger } from "../src/logger.js";
import { startRuntime, type RunningRuntime } from "../src/runtime.js";
import { WindowsRuntimeHost } from "../src/windows-host.js";

describe("Windows runtime sleep handoff", () => {
  const now = Date.parse("2035-06-18T10:00:00Z");
  let runtime: RunningRuntime;
  let host: WindowsRuntimeHost;
  let home: string;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-host-"));
    runtime = await startRuntime({
      home, memory: true, clock: new FakeClock(new Date(now).toISOString()),
      logger: silentLogger, notifier: new MemoryNotifier(),
    });
    await runtime.scheduler.tick();
    vi.spyOn(runtime.scheduler, "nextTickAt", "get").mockReturnValue(now + 600_000);
    vi.spyOn(Date, "now").mockReturnValue(now - 61_000);
    host = new WindowsRuntimeHost(47831);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await runtime.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.runIf(process.platform === "win32")("serves desktop SSE on a private pipe and retains the home and token across sleep", async () => {
    await runtime.stop();
    vi.stubEnv("TODOCUE_HOST_PID", String(process.ppid));
    vi.stubEnv("TODOCUE_HOST_PORT", "47831");
    vi.spyOn(WindowsRuntimeHost.prototype, "serve").mockImplementation(function (this: WindowsRuntimeHost) { host = this; });
    const start = () => startRuntime({
      home, windowsHostPort: 47831, clock: new FakeClock(new Date(now).toISOString()),
      logger: silentLogger, notifier: new MemoryNotifier(),
    });
    runtime = await start();
    const { token, baseUrl, paths } = runtime;
    const { task } = runtime.engine.createTask({ title: "keep across restarts" });
    await runtime.scheduler.tick();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ socketPath: host.pipe, path: "/v1/events", agent: false,
        headers: { Authorization: `Bearer ${token}`, "X-TodoCue-Desktop": "1" } }, resolve).on("error", reject);
    });
    response.resume();
    try {
      expect(response.statusCode).toBe(200);
      vi.mocked(Date.now).mockReturnValue(now);
      expect(host.prepareSleep(runtime, 1)).not.toBeNull();
      await runtime.stop();
      expect(JSON.parse(fs.readFileSync(paths.connection, "utf8"))).toMatchObject({ pid: process.ppid, windowsSleeping: true, baseUrl, token });
      runtime = await start();
      expect(runtime.token).toBe(token);
      expect(runtime.engine.getTask(task.id).title).toBe(task.title);
      expect(JSON.parse(fs.readFileSync(paths.connection, "utf8"))).toMatchObject({ pid: process.pid, windowsHostPid: process.ppid, baseUrl });
      expect(JSON.parse(fs.readFileSync(paths.connection, "utf8"))).not.toHaveProperty("windowsSleeping");
    } finally {
      response.destroy();
    }
  });

  it("uses the earliest planner, task or scheduler deadline, leaving cold-start time", () => {
    expect(host.wakeAt(runtime, 0, now)).toBe(now + 570_000);
    const file = path.join(home, "planner.json");
    fs.writeFileSync(file, JSON.stringify({ enabled: true, nextAt: new Date(now + 200_000).toISOString() }));
    expect(host.wakeAt(runtime, 0, now)).toBe(now + 170_000);
    fs.writeFileSync(file, JSON.stringify({ enabled: false, nextAt: null }));
    vi.spyOn(runtime.engine, "nextReminderAtMs").mockReturnValue(now + 120_000);
    expect(host.wakeAt(runtime, 0, now)).toBe(now + 90_000);
    fs.writeFileSync(file, "{");
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ enabled: true, nextAt: null }));
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
  });

  it("rejects recent activity, unmatched transfers, ticking or unarmed schedulers and imminent work", () => {
    expect(host.wakeAt(runtime, 0, now - 5000)).toBeNull();
    expect(host.wakeAt(runtime, 1, now)).toBeNull();
    vi.spyOn(runtime.scheduler, "isTicking", "get").mockReturnValueOnce(true);
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
    vi.spyOn(runtime.scheduler, "nextTickAt", "get").mockReturnValueOnce(null).mockReturnValueOnce(now + 89_000);
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
  });

  it("keeps focus sessions and notification authorization in memory", async () => {
    const notifier = host.track(new MemoryNotifier());
    const pending = notifier.requestAuthorization();
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
    await pending;
    expect(host.wakeAt(runtime, 0, now)).not.toBeNull();
    const response = await runtime.app.inject({
      method: "POST", url: "/v1/focus/start", headers: { authorization: `Bearer ${runtime.token}` }, payload: { minutes: 20 },
    });
    expect(response.statusCode).toBe(200);
    expect(host.wakeAt(runtime, 0, now)).toBeNull();
  });

  it.each([true, false])("only releases authenticated desktop SSE (desktop=%s)", async desktop => {
    host.observe(runtime.app.server, runtime.token);
    const controller = new AbortController();
    try {
      const response = await fetch(`${runtime.baseUrl}/v1/events`, {
        headers: { Authorization: `Bearer ${runtime.token}`, ...(desktop ? { "X-TodoCue-Desktop": "1" } : {}) },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(host.wakeAt(runtime, 1, now)).toBe(desktop ? now + 570_000 : null);
    } finally {
      controller.abort();
    }
  });
});
