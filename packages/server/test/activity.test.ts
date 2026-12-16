import { afterAll, beforeAll, expect, it } from "vitest";
import { FakeClock, MemoryNotifier } from "@todocue/engine";
import { TodoCueClient, startRuntime, type RunningRuntime } from "../src/index.js";
import { silentLogger } from "../src/logger.js";

let rt: RunningRuntime;
let desktop: TodoCueClient, agent: TodoCueClient, cli: TodoCueClient;
beforeAll(async () => {
  rt = await startRuntime({ memory: true, clock: new FakeClock("2026-09-07T01:00:00.000Z"), notifier: new MemoryNotifier(), logger: silentLogger });
  desktop = new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token });
  agent = new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token, origin: "mcp:Claude Code" });
  cli = new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token, origin: "cli" });
});
afterAll(async () => { await rt.stop(); });

it("marks who created a task and keeps the mark through the Trash", async () => {
  const { task } = await agent.createTask({ title: "整理评审意见" });
  expect(task.origin).toBe("mcp:Claude Code");
  const { task: mine } = await desktop.createTask({ title: "自己记的" });
  expect(mine.origin).toBeUndefined();
  const board = await desktop.board();
  expect(board.all.find((t) => t.id === task.id)?.origin).toBe("mcp:Claude Code");

  const { task: removed } = await desktop.deleteTask(task.id, { expectedVersion: task.version });
  const restored = rt.engine.restoreTask(task.id, removed.version);
  expect(restored.origin).toBe("mcp:Claude Code");
});

it("records CLI and MCP writes, not the desktop's, and not a replayed request", async () => {
  const before = (await desktop.activity()).entries.length;
  const { task } = await cli.createTask({ title: "交报销" }, { idempotencyKey: "k-1" });
  await cli.createTask({ title: "交报销" }, { idempotencyKey: "k-1" }); // replay: same result, no second entry
  await cli.completeTask(task.id, { expectedVersion: task.version });
  await desktop.createTask({ title: "桌面端" });
  await new TodoCueClient({ baseUrl: rt.baseUrl, token: rt.token, origin: "<script>" }).createTask({ title: "伪造来源" });
  const entries = (await desktop.activity()).entries.slice(0, (await desktop.activity()).entries.length - before);
  expect(entries.map((e) => [e.origin, e.action, e.title])).toEqual([
    ["cli", "complete", "交报销"],
    ["cli", "create", "交报销"],
  ]);
  expect(entries[0]!.taskId).toBe(task.id);
});

it("holds AI-created tasks for review when asked, until they are kept", async () => {
  expect(await desktop.agentReview()).toEqual({ enabled: false });
  await desktop.setAgentReview(true);
  const { task } = await agent.createTask({ title: "AI 建议：周五前交方案" });
  const { task: typed } = await cli.createTask({ title: "命令行不需要确认" });
  let board = await desktop.board();
  expect(board.all.some((t) => t.id === task.id)).toBe(false);
  expect(board.review?.map((t) => t.id)).toEqual([task.id]);
  expect(board.all.some((t) => t.id === typed.id)).toBe(true);
  await desktop.acceptTask(task.id);
  board = await desktop.board();
  expect(board.review).toEqual([]);
  expect(board.all.some((t) => t.id === task.id)).toBe(true);
  await desktop.setAgentReview(false);
});
