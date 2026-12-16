import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Task } from "@todocue/shared";
import { defaultQuickOptions, quickPlan, WindowsEmpty, WindowsHomeHeader, WindowsQuickOptions } from "../src/WindowsHome.js";
import { TaskMetadata } from "../src/metadata.js";

const home = {
  view: "today" as const,
  onView: () => {},
  onCompleted: () => {},
  label: (view: string) => view,
  language: "zh-CN",
  context: { now: "2026-12-12T03:00:00.000Z", timezone: "America/New_York" },
  count: 3,
  completed: 1,
};

describe("Windows task overview", () => {
  it("uses the board date for quick add and preserves priority across a year boundary", () => {
    expect(quickPlan("2026-12-31", defaultQuickOptions)).toEqual({ scheduledDate: "2026-12-31", priority: "none" });
    for (const priority of ["none", "low", "medium", "high"] as const) {
      expect(quickPlan("2026-12-31", { tomorrow: true, priority })).toEqual({ scheduledDate: "2027-01-01", priority });
    }
  });

  it("offers quick controls or a smart preview, never both", () => {
    const renderOptions = (smart: boolean) => renderToStaticMarkup(createElement(WindowsQuickOptions, {
      language: "zh-CN", smart, options: { tomorrow: true, priority: "medium" }, onChange: () => {},
    }));
    expect(renderOptions(false)).toContain('aria-pressed="true">明天');
    expect(renderOptions(false)).toContain('value="medium" selected="">重要');
    expect(renderOptions(true)).toContain("按回车预览");
    expect(renderOptions(true)).not.toContain("<select");
  });

  it("removes only redundant day labels from Today, not due dates, projects or other days", () => {
    const metadata = (scheduledDate: string, compactToday = true) => renderToStaticMarkup(createElement(TaskMetadata, {
      language: "zh-CN", today: "2026-12-12", compactToday,
      task: { scheduledDate, priority: "high", dueDate: "2026-12-13", timezone: "UTC", project: "设计", attachments: [] } as Task,
    }));
    const compact = metadata("2026-12-12");
    expect(compact).not.toContain("今天");
    expect(compact).toContain("截止 明天");
    expect(compact).toContain("设计");
    expect(metadata("2026-12-13")).toContain("<span>明天</span>");
    expect(metadata("2026-12-12", false)).toContain("今天");
  });

  it("uses the board's local day and includes open and completed work in the total", () => {
    const markup = renderToStaticMarkup(createElement(WindowsHomeHeader, home));
    expect(markup).toContain("12月11日");
    expect(markup).toMatch(/class="sr-only">3<\/span>.*件待办/);
    expect(markup).toContain('aria-valuenow="1"');
    expect(markup).toContain('aria-valuemax="4"');
    expect(markup).toContain("25%");
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it("does not imply progress before loading, without tasks, or outside Today", () => {
    for (const overrides of [{ context: undefined }, { count: 0, completed: 0 }, { view: "all" as const }]) {
      const markup = renderToStaticMarkup(createElement(WindowsHomeHeader, { ...home, ...overrides }));
      expect(markup).not.toContain('role="progressbar"');
    }
  });

  it("distinguishes empty, completed, and filtered lists without duplicating quick add", () => {
    const empty = (language: string, completed: number, searching = false) =>
      renderToStaticMarkup(createElement(WindowsEmpty, { view: "today", language, completed, searching }));
    expect(empty("zh-CN", 0)).toContain("从一件小事开始");
    expect(empty("zh-CN", 0)).not.toContain("<button");
    expect(empty("en", 1)).toContain("All done for today");
    expect(empty("zh-CN", 1, true)).toContain("没有匹配的任务");
    expect(empty("en", 1, true)).not.toContain("All done");
  });
});
