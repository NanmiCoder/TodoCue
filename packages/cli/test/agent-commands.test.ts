import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TodoCueClient } from "@todocue/server";
import { registerOpsCommands } from "../src/commands/ops.js";
import { registerTaskCommands } from "../src/commands/tasks.js";

vi.mock("@todocue/server", async (original) => ({
  ...await original<typeof import("@todocue/server")>(),
  isRuntimeAlive: async () => ({ baseUrl: "http://127.0.0.1:1", pid: 42, runtimeVersion: "test", startedAt: "now", token: "private-credential" }),
}));
vi.mock("../src/service.js", async (original) => ({
  ...await original<typeof import("../src/service.js")>(),
  launchAgentStatus: async () => ({ installed: true, loaded: true, detail: "ready" }),
}));

function commands() {
  const program = new Command().exitOverride();
  const snoozeTask = vi.fn(async () => ({ task: {} }));
  const createTask = vi.fn(async () => ({ task: {} }));
  const updateTask = vi.fn(async () => ({ task: {} }));
  const client = () => ({
    context: async () => ({ now: "2030-01-01T12:00:00Z", today: "2030-01-01", timezone: "UTC" }),
    createTask, updateTask, snoozeTask,
  } as unknown as TodoCueClient);
  const out = () => ({ json: true });
  registerTaskCommands(program, { client, out });
  registerOpsCommands(program, { client, out, home: () => "/isolated" });
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  return { run: (...args: string[]) => program.parseAsync(args, { from: "user" }), snoozeTask, createTask, updateTask, write };
}

afterEach(() => vi.restoreAllMocks());

describe("agent CLI", () => {
  it("limits runtime status to public fields", async () => {
    const { run, write } = commands();
    await run("service", "status");
    const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(output).not.toContain("private-credential");
    expect(JSON.parse(output).runtime).toEqual({ baseUrl: "http://127.0.0.1:1", pid: 42, runtimeVersion: "test", startedAt: "now" });
  });

  it("keeps priority, scheduling, deadline and reminder independent", async () => {
    const { run, createTask } = commands();
    await run("add", "交报销", "--date", "today", "--due-at", "tomorrow 17:00", "--priority", "high",
      "--remind", "+10m", "--estimate", "0", "--tz", "UTC", "--idempotency-key", "qa-one");
    expect(createTask).toHaveBeenCalledWith({
      title: "交报销", scheduledDate: "2030-01-01", dueAt: "2030-01-02T17:00:00",
      priority: "high", reminderAt: "2030-01-01T12:10:00.000Z", estimateMinutes: 0, timezone: "UTC",
    }, { idempotencyKey: "qa-one" });
  });

  it("edits priority and attachments while clearing only the specified fields", async () => {
    const { run, updateTask } = commands();
    await run("edit", "t_demo", "--title", "改名", "--priority", "none", "--clear-estimate",
      "--clear-remind", "--remove-attachment", "a", "--remove-attachment", "b", "--expect", "7");
    expect(updateTask).toHaveBeenCalledWith("t_demo", {
      title: "改名", expectedVersion: 7, priority: "none", estimateMinutes: null, reminderAt: null, removeAttachmentIds: ["a", "b"],
    });
  });

  it("creates a weekly series using local times", async () => {
    const { run, createTask } = commands();
    await run("add", "周会", "--repeat", "weekly", "--weekdays", "mon,周三,5", "--time", "09:00",
      "--remind-time", "08:50", "--start", "tomorrow", "--end", "+7d", "--priority", "medium");
    expect(createTask).toHaveBeenCalledWith({
      title: "周会", repeat: { kind: "weekly", weekdays: [1, 3, 5] }, scheduledTime: "09:00",
      reminderTime: "08:50", startDate: "2030-01-02", endDate: "2030-01-08", priority: "medium",
    }, { idempotencyKey: expect.any(String) });
  });

  it.each([
    ["add", "--repeat", "monthly"], ["add", "--time", "19:30"], ["add", "--repeat", "daily", "--due", "today"],
    ["add", "--repeat", "daily", "--weekdays", "fri"], ["add", "--repeat", "weekly", "--weekdays", "4a"],
    ["edit", "--estimate", "15.5"], ["edit", "--expect", "4a"], ["edit", "--clear-estimate", "--estimate", "0"],
    ["edit", "--clear-remind", "--remind", "+10m"], ["edit", "--clear-schedule", "--date", "tomorrow"],
    ["edit", "--clear-due", "--due-at", "12:00"], ["edit", "--clear-notes", "--notes", "note"],
    ["edit", "--clear-project", "--project", "team"],
  ])("refuses to silently ignore or truncate %s %s %s", async (command, ...args) => {
    const { run, createTask, updateTask } = commands();
    await expect(run(command, "t_demo", ...args)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(createTask).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("passes a version with a specific reminder time or a duration", async () => {
    const exact = commands();
    const time = "2030-01-02T09:00:00+08:00";
    await exact.run("snooze", "t_demo", "--until", time, "--expect", "4");
    expect(exact.snoozeTask).toHaveBeenCalledWith("t_demo", { until: time, expectedVersion: 4 });
    const delay = commands();
    await delay.run("snooze", "t_demo", "--minutes", "37", "--expect", "5");
    expect(delay.snoozeTask).toHaveBeenCalledWith("t_demo", { minutes: 37, expectedVersion: 5 });
  });

  it.each([["--until", "+2h", "--minutes", "2"], ["--expect", "4a"], ["--minutes", "15.5"]])("rejects ambiguous or malformed input starting with %s", async (...args) => {
    const { run, snoozeTask } = commands();
    await expect(run("snooze", "t_demo", ...args)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(snoozeTask).not.toHaveBeenCalled();
  });
});
