import { describe, expect, it } from "vitest";
import { buildMcpServer } from "../src/commands/mcp.js";
import type { TodoCueClient } from "@todocue/server";

type Message = { id?: number; result?: Record<string, unknown> };

/** Talk to the MCP server in-process, recording which origin each client was built for. */
async function session(fake: Partial<TodoCueClient>) {
  const origins: (string | undefined)[] = [];
  const server = buildMcpServer((origin) => { origins.push(origin); return fake as TodoCueClient; });
  const waiting = new Map<number, (message: Message) => void>();
  const transport = {
    onmessage: undefined as undefined | ((message: unknown) => void),
    onclose: undefined as undefined | (() => void),
    onerror: undefined as undefined | ((error: Error) => void),
    async start() {},
    async close() { transport.onclose?.(); },
    async send(message: Message) { if (message.id !== undefined) waiting.get(message.id)?.(message); },
  };
  await server.connect(transport as never);
  let id = 0;
  const call = (method: string, params: object) => new Promise<Message>((resolve) => {
    waiting.set(++id, resolve);
    transport.onmessage?.({ jsonrpc: "2.0", id, method, params });
  });
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude Code", version: "1" } });
  transport.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { call, origins, close: () => server.close() };
}

describe("MCP assistance", () => {
  it("offers ready-made prompts, including one that takes a task", async () => {
    const { call, close } = await session({});
    const prompts = (await call("prompts/list", {})).result!.prompts as { name: string; arguments?: { name: string }[] }[];
    expect(prompts.map((p) => p.name)).toEqual(["plan_today", "weekly_review", "triage_overdue", "split_task"]);
    expect(prompts.find((p) => p.name === "split_task")!.arguments?.map((a) => a.name)).toEqual(["task"]);
    const split = (await call("prompts/get", { name: "split_task", arguments: { task: "t_123" } })).result!;
    expect(JSON.stringify(split)).toContain("todocue_add_checklist_items");
    await close();
  });

  it("serves today as a resource and marks the client's writes with its name", async () => {
    const today = { date: "2026-09-07", items: [] };
    const { call, origins, close } = await session({ today: async () => today } as never);
    const resources = (await call("resources/list", {})).result!.resources as { uri: string }[];
    expect(resources.map((r) => r.uri)).toEqual(["todocue://today", "todocue://next"]);
    const read = (await call("resources/read", { uri: "todocue://today" })).result!.contents as { text: string }[];
    expect(JSON.parse(read[0]!.text)).toEqual(today);
    expect(origins).toEqual(["mcp:Claude Code"]);
    await close();
  });

  it("appends checklist steps one by one on the latest versions", async () => {
    const calls: unknown[] = [];
    let version = 3;
    const request = async (method: string, _path: string, body?: { title: string }) => {
      calls.push([method, body ?? null]);
      if (method === "PATCH") version++;
      return { version, task: { version: 7 }, items: [] };
    };
    const { call, close } = await session({ request } as never);
    const result = (await call("tools/call", { name: "todocue_add_checklist_items", arguments: { id: "t_1", items: ["列出提纲", "写初稿"] } })).result!;
    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      ["GET", null],
      ["PATCH", { action: "add", title: "列出提纲", expectedVersion: 3, expectedTaskVersion: 7 }],
      ["PATCH", { action: "add", title: "写初稿", expectedVersion: 4, expectedTaskVersion: 7 }],
    ]);
    await close();
  });
});
