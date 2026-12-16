import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { MemoryNotifier } from "@todocue/engine";
import { runtimePaths } from "../src/config.js";
import { startRuntime, type RunningRuntime } from "../src/runtime.js";
import { silentLogger } from "../src/logger.js";

let runtime: RunningRuntime | undefined;
afterEach(async () => { await runtime?.stop(); runtime = undefined; });

it("keeps the reason a start failed, then clears it once a start succeeds", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-startup-"));
  const paths = runtimePaths(home);
  fs.writeFileSync(paths.database, "this is not a database, it only has the name of one");
  await expect(startRuntime({ home, port: 0, notifier: new MemoryNotifier(), logger: silentLogger })).rejects.toThrow();
  const recorded = JSON.parse(fs.readFileSync(paths.startupError, "utf8"));
  expect(recorded.code).toBe("SQLITE_NOTADB");
  expect(Date.parse(recorded.at)).not.toBeNaN();

  fs.rmSync(paths.database);
  runtime = await startRuntime({ home, port: 0, notifier: new MemoryNotifier(), logger: silentLogger });
  expect(fs.existsSync(paths.startupError)).toBe(false);
});

it("waits for a lock another process briefly holds while the runtime starts", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-locked-"));
  const paths = runtimePaths(home);
  // Another process (a CLI call, a backup) holds the file for a moment while the runtime starts.
  const holder = spawn(process.execPath, ["-e", `
    const db = new (require("better-sqlite3"))(process.argv[1]);
    db.exec("CREATE TABLE held(x)"); db.exec("BEGIN EXCLUSIVE");
    process.stdout.write("locked\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
    db.exec("COMMIT"); db.close();`, paths.database], { cwd: path.resolve(__dirname, ".."), stdio: ["ignore", "pipe", "inherit"] });
  await once(holder.stdout!, "data");
  runtime = await startRuntime({ home, port: 0, notifier: new MemoryNotifier(), logger: silentLogger });
  expect(runtime.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  await once(holder, "exit");
});

it("does not take another data directory's runtime, found at a stale address, for its own", async () => {
  const { isRuntimeAlive } = await import("../src/runtime.js");
  const { writeSecretJson } = await import("../src/config.js");
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-a-"));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-b-"));
  runtime = await startRuntime({ home: homeA, port: 0, notifier: new MemoryNotifier(), logger: silentLogger });
  const pathsB = runtimePaths(homeB);
  fs.mkdirSync(homeB, { recursive: true });
  writeSecretJson(pathsB.connection, { baseUrl: runtime.baseUrl, token: "b".repeat(43), pid: 1, startedAt: new Date().toISOString(), runtimeVersion: "0" });
  expect(await isRuntimeAlive(pathsB)).toBeNull();
  expect((await isRuntimeAlive(runtimePaths(homeA)))?.baseUrl).toBe(runtime.baseUrl);
});
