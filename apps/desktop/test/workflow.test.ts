import path from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { type WorkflowWait } from "@todocue/shared";
import { parseWorkflowForm, workflowExample, workflowHandoff, workflowLocation } from "../src/workflowModel.js";

const wait: WorkflowWait = {
  waitId: "58dacffa-8214-483d-bef9-a49d8b625fbf", kind: "pr", receivedAt: null, status: "waiting",
};

it("normalizes form fields, retains the line and permits clearing the context", () => {
  const form = new FormData();
  form.set("progress", "  ");
  expect(parseWorkflowForm(form)).toEqual({ success: true, data: {} });
  form.set("line", "42");
  expect(parseWorkflowForm(form).success).toBe(false);
  form.set("file", String.raw`C:\项目\read me.ts`);
  form.set("branch", " topic/new-feature ");
  const result = parseWorkflowForm(form);
  expect(result.data?.branch).toBe("topic/new-feature");
  expect(result.data?.line).toBe(42);
  expect(workflowLocation(result.data!)).toBe(String.raw`C:\项目\read me.ts:42`);
});

it("copies only explicit handoff fields by default, as literal Markdown blocks", () => {
  const task = { project: "TodoCue", title: "Release", notes: "Unrelated private notes" };
  const context = {
    file: "/local/secret.ts", line: 42, directory: "/local", branch: "feature/checkout",
    conversationUrl: "https://example.org/chat?token=secret#private", repository: "https://example.org/repo#ref",
    progress: "OK\r\n![tracker](https://invalid)", blockers: "Review", nextStep: "Merge",
  };
  const summary = workflowHandoff(task, context, "en");
  expect(summary).toContain("## Project\n\n    TodoCue");
  expect(summary).toContain("## Completed\n\n    OK\n    ![tracker]");
  expect(summary).toContain("## Blockers\n\n    Review");
  expect(summary).toContain("## Next step\n\n    Merge");
  expect(summary).not.toMatch(/local|secret|checkout|example.org|Unrelated/);
  const extended = workflowHandoff(task, context, "zh-CN", true);
  expect(extended).toContain("## 文件\n\n    /local/secret.ts:42");
  expect(extended).toContain("https://example.org/chat");
  expect(extended).toContain("feature/checkout");
  expect(extended).not.toMatch(/token=|#private|#ref|Unrelated/);
});

it("builds a runnable callback using only a local connection and a fresh wait", () => {
  const command = workflowExample("t_test123", wait);
  expect(command).toMatch(/^node -e "[^"\n]+"$/);
  expect(command).not.toContain("mock-secret");
  const source = command.slice(9, -1);
  let baseUrl = "http://127.0.0.1:4321";
  const end = vi.fn();
  const request = vi.fn(() => ({ end }));
  const readFileSync = vi.fn(() => JSON.stringify({ baseUrl, token: "mock-secret" }));
  const modules: Record<string, unknown> = { "node:path": path, "node:fs": { readFileSync }, "node:http": { request } };
  const execute = () => runInNewContext(source, {
    require: (name: string) => modules[name], process: { env: { TODOCUE_HOME: "mock-home" } },
  });
  execute();
  expect(readFileSync).toHaveBeenCalledWith(path.join("mock-home", "connection.json"), "utf8");
  expect(request).toHaveBeenCalledWith({
    hostname: "127.0.0.1", port: 4321, agent: false, method: "POST", path: "/v1/tasks/t_test123/workflow/events",
    headers: { Authorization: "Bearer mock-secret", "Content-Type": "application/json" },
  }, expect.any(Function));
  expect(JSON.parse(end.mock.calls[0]![0])).toEqual({ waitId: wait.waitId, kind: wait.kind });
  baseUrl = "http://example.org:4321";
  expect(execute).toThrow(/local TodoCue/);
  expect(request).toHaveBeenCalledOnce();
  expect(() => workflowExample("t_bad;run", wait)).toThrow();
  expect(() => workflowExample("t_test123", { ...wait, waitId: "bad" })).toThrow();
  expect(() => workflowExample("t_test123", { ...wait, status: "submitted" })).toThrow();
});
