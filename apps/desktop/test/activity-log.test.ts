import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "@todocue/shared";
import { activityBatches, activityVerb, originLabel } from "../src/activityLog.js";

const entry = (id: number, at: string, origin = "mcp:Claude Code", action = "create"): ActivityEntry =>
  ({ id, at: `2026-09-07T${at}:00.000Z`, origin, action, taskId: `t${id}`, title: `task ${id}` });

describe("activity log", () => {
  it("groups one origin's writes until a ten-minute pause or another origin, newest batch first", () => {
    const batches = activityBatches([
      entry(1, "01:00"), entry(2, "01:04"), entry(3, "01:13"), // one batch
      entry(4, "01:30"),                                       // after a pause
      entry(5, "01:31", "cli", "complete"),                     // another origin
    ]);
    expect(batches.map((b) => [b.origin, b.entries.map((e) => e.id)])).toEqual([
      ["cli", [5]], ["mcp:Claude Code", [4]], ["mcp:Claude Code", [1, 2, 3]],
    ]);
    expect(batches[2]!.from).toBe("2026-09-07T01:00:00.000Z");
    expect(batches[2]!.to).toBe("2026-09-07T01:13:00.000Z");
  });

  it("names origins and actions", () => {
    expect(originLabel("mcp:Claude Code", "zh-CN")).toBe("Claude Code (MCP)");
    expect(originLabel("cli", "zh-CN")).toBe("命令行");
    expect(originLabel("mcp", "en")).toBe("An MCP client");
    expect(activityVerb("cancel", "zh-CN")).toBe("不做了");
  });
});

describe("note links", async () => {
  const { noteLinks } = await import("../src/activityLog.js");
  it("finds https links in notes, without trailing punctuation or repeats, at most three", () => {
    expect(noteLinks("会议：https://meet.example.com/abc。 资料 https://www.docs.example.com/x?y=1, 又见 https://meet.example.com/abc"))
      .toEqual([{ url: "https://meet.example.com/abc", host: "meet.example.com" }, { url: "https://www.docs.example.com/x?y=1", host: "docs.example.com" }]);
    expect(noteLinks("http://plain.example.com 不算")).toEqual([]);
    expect(noteLinks(null)).toEqual([]);
  });
});
