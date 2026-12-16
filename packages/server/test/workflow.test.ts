import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { ZodError } from "zod";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  bindFocusEngine, FakeClock, FocusStore, MemoryNotifier, openDatabase, TaskEngine, updateReminderPolicy,
} from "@todocue/engine";
import { TodoCueError, WorkflowEventKind, type TaskWorkflow, type WorkflowSignal } from "@todocue/shared";
import { registerWorkflow } from "../src/workflow.js";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "todocue-workflow-"));
  const { db } = openDatabase({ path: ":memory:" });
  const clock = new FakeClock("2026-10-05T09:00:00Z");
  const engine = new TaskEngine({ db, clock, timezone: "UTC" });
  const unbind = bindFocusEngine(home, engine);
  const notifier = new MemoryNotifier();
  const { task } = engine.createTask({ title: "Private title", reminderAt: "2026-10-05T10:00:00Z" });
  const url = `/v1/tasks/${task.id}/workflow`;
  const headers = { authorization: "Bearer test" };
  const start = () => {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      const status = error instanceof TodoCueError ? error.httpStatus : error instanceof ZodError ? 400 : 500;
      reply.code(status).send();
    });
    registerWorkflow(app, { engine, notifier, token: "test",
      doctorInfo: () => ({ home, databasePath: ":memory:", schemaVersion: 1, baseUrl: "http://127.0.0.1:1" }) });
    return app;
  };
  let app = start();
  onTestFinished(async () => {
    await app.close();
    unbind();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const read = async () => (await app.inject({ url, headers })).json<TaskWorkflow>();
  const patch = (payload: object) => app.inject({ method: "PATCH", url, headers, payload });
  const signal = (payload: object) => app.inject({ method: "POST", url: `${url}/events`, headers, payload });
  const arm = async (kind: WorkflowEventKind = "build"): Promise<WorkflowSignal> => {
    const response = await patch({ expectedVersion: (await read()).version, wait: kind });
    expect(response.statusCode).toBe(200);
    return { kind, waitId: response.json<TaskWorkflow>().wait!.waitId };
  };
  return { app, home, task, engine, notifier, url, headers, read, patch, signal, arm,
    restart: async () => { await app.close(); app = start(); } };
}

describe("local workflow", () => {
  it("requires a local Bearer header, including for callbacks", async () => {
    const { app, headers, url, arm, notifier } = fixture();
    const payload = await arm();
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { authorization: "Bearer fake" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `${url}/events?token=test`, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `${url}/events`, payload, headers, remoteAddress: "192.0.2.42" })).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).headers["cache-control"]).toContain("no-store");
    expect(notifier.delivered).toHaveLength(0);
  });

  it("round-trips context, rejects stale writers and clears data on deletion", async () => {
    const { engine, task, read, patch, restart } = fixture();
    expect(await read()).toEqual({ version: 0, context: {}, wait: null });
    const context = { directory: "D:/work", repository: "https://example.org/repo", branch: "feat/设计-1",
      file: "D:/work/src/use.ts", line: 52, conversationUrl: "https://example.org/chat", webUrl: "https://example.org/issue",
      progress: "Done", blockers: "Review", nextStep: "Merge" };
    expect((await patch({ expectedVersion: 0, context })).statusCode).toBe(200);
    expect((await patch({ expectedVersion: 0, context: {} })).statusCode).toBe(409);
    await restart();
    expect(await read()).toEqual({ version: 1, context, wait: null });
    expect(engine.getTask(task.id)).toEqual(task);
    engine.deleteTask(task.id);
    expect(engine.db.prepare("SELECT * FROM task_workflows").all()).toEqual([]);
  });

  it("rejects executable or malformed targets and extra signal payloads", async () => {
    const { patch, signal, arm, read } = fixture();
    for (const context of [{ line: 1 }, { file: "relative" }, { directory: "//server/share" }, { directory: "C:/CON" },
      { file: "D:/src/../secret" }, { file: "D:/file:stream" }, { file: "/src/file", line: 0 }, { branch: "--help" },
      { branch: "main;run" }, { webUrl: "file:///tmp/task" }, { conversationUrl: "javascript:run()" },
      { repository: "https://user:password@example.org/" }, { command: "run" }]) {
      expect((await patch({ expectedVersion: 0, context })).statusCode).toBe(400);
    }
    const wait = await arm();
    expect((await signal({ ...wait, message: "untrusted" })).statusCode).toBe(400);
    expect((await read()).wait?.status).toBe("waiting");
  });

  it.each(WorkflowEventKind.options)("consumes %s once, independently of scheduled reminders", async kind => {
    const { engine, task, notifier, signal, arm, read, restart } = fixture();
    const reminders = engine.listReminders();
    const wait = await arm(kind);
    const responses = await Promise.all([signal(wait), signal(wait)]);
    expect(responses.map(response => response.json().triggered).sort()).toEqual([false, true]);
    await restart();
    expect((await signal(wait)).json()).toEqual({ triggered: false, status: "submitted" });
    expect((await read()).wait).toEqual({ ...wait, status: "submitted", receivedAt: engine.nowIso() });
    expect(notifier.delivered).toHaveLength(1);
    expect(notifier.delivered[0]?.taskId).toBe(task.id);
    expect(engine.listReminders()).toEqual(reminders);
    expect(engine.getTask(task.id)).toEqual(task);
  });

  it("invalidates cancelled, replaced, wrong-kind and completed waits", async () => {
    const { engine, task, notifier, arm, patch, read, signal } = fixture();
    const first = await arm();
    expect((await signal({ ...first, kind: "test" })).statusCode).toBe(409);
    expect((await patch({ expectedVersion: 1, wait: null })).statusCode).toBe(200);
    expect((await signal(first)).statusCode).toBe(409);
    const second = await arm();
    expect(second.waitId).not.toEqual(first.waitId);
    expect((await signal(first)).statusCode).toBe(409);
    engine.completeTask(task.id);
    expect((await patch({ expectedVersion: (await read()).version, wait: "reply" })).statusCode).toBe(409);
    engine.reopenTask(task.id);
    expect((await read()).wait).toBeNull();
    expect((await signal(second)).statusCode).toBe(409);
    expect(notifier.delivered).toHaveLength(0);
  });

  it("preserves newer context and waits during a slow delivery", async () => {
    const { notifier, arm, patch, signal, read } = fixture();
    let finish!: (channel: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const deliver = vi.spyOn(notifier, "deliver").mockReturnValue(pending);
    const first = await arm();
    const request = Promise.resolve(signal(first));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    expect((await signal(first)).json()).toEqual({ triggered: false, status: "received" });
    const context = { progress: "Updated" };
    await patch({ expectedVersion: (await read()).version, context });
    const second = await arm("file");
    finish("memory");
    await request;
    expect(await read()).toMatchObject({ context, wait: { ...second, status: "waiting" } });
  });

  it("redacts private notifications and never includes context in responses to events", async () => {
    const { engine, home, notifier, signal, patch, arm } = fixture();
    updateReminderPolicy(home, engine.now(), "UTC", { privacy: true });
    await patch({ expectedVersion: 0, context: { progress: "Private progress" } });
    const result = await signal(await arm());
    expect(result.json()).toEqual({ triggered: true, status: "submitted" });
    expect(notifier.delivered[0]?.title).toEqual("TodoCue");
    expect(JSON.stringify(notifier.delivered)).not.toContain("Private");
  });

  it.each(["focus", "quiet"])("records callbacks silently during %s", async mode => {
    const { engine, home, notifier, signal, arm } = fixture();
    if (mode === "focus") new FocusStore(engine).start({ minutes: 25 });
    else updateReminderPolicy(home, engine.now(), "UTC", { minutes: 30 });
    const wait = await arm();
    expect((await signal(wait)).json()).toEqual({ triggered: true, status: "quiet" });
    expect((await signal(wait)).json().triggered).toBe(false);
    expect(notifier.delivered).toHaveLength(0);
  });

  it("records a delivery error without exposing it or replaying it", async () => {
    const { notifier, arm, signal } = fixture();
    notifier.failNext = "sensitive helper output";
    const wait = await arm();
    expect((await signal(wait)).json()).toEqual({ triggered: true, status: "failed" });
    expect((await signal(wait)).json()).toEqual({ triggered: false, status: "failed" });
    expect(notifier.delivered).toHaveLength(0);
  });
});
