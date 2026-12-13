import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Board } from "@todocue/client";
import { MAX_CHECKLIST_ITEMS, MAX_SUBTASKS, type ChecklistSnapshot, type Task } from "@todocue/shared";
import { Checklists } from "../src/Checklists.js";
import { checklistApplication, checklistPresets, copyChecklist, editChecklist, previewChecklist } from "../src/checklistDraft.js";
import { workspaceRequest } from "../src/workspace.js";

vi.mock("../src/workspace.js", () => ({ workspaceRequest: vi.fn() }));

const task = (title: string, status: Task["status"] = "todo") => ({ id: title, title, status, version: 1 }) as Task;
const snapshot: ChecklistSnapshot = {
  task: task("Release"), version: 4,
  items: [{ id: crypto.randomUUID(), title: "Check tests", checked: true }],
  subtasks: [task("Publish", "done"), task("Review"), task("Skip", "cancelled")],
  unavailableSubtaskIds: ["deleted"], progress: { done: 2, total: 3 },
};

it("renders four bilingual presets and previews the selected target without writing", () => {
  const props = { board: { all: [] } as unknown as Board, refresh: vi.fn(), openTask: vi.fn(), startFocus: vi.fn() };
  for (const language of ["en", "zh-CN"] as const) {
    const en = language === "en";
    const presets = checklistPresets(en);
    expect(presets).toHaveLength(4);
    const markup = renderToStaticMarkup(createElement(Checklists, { ...props, language, task: snapshot.task }));
    for (const preset of presets) {
      expect(markup).toContain(preset.title);
      expect(previewChecklist(editChecklist(preset))).toEqual({ draft: preset, valid: true, tooMany: false });
    }
    expect(markup).toContain(presets[0]!.items[0]);
    expect(markup).toContain(en ? "Append to task" : "追加到所选任务");
    expect(markup).toContain(en ? "Save template" : "保存模板");
  }
  expect(workspaceRequest).not.toHaveBeenCalled();
});

it("normalizes line breaks and whitespace, rejects empty or oversized entries", () => {
  const editor = { title: "  周报  ", items: "  核对 \r\n\n 汇总\r\n ", subtasks: "发送\r 跟进" };
  expect(previewChecklist(editor).draft).toEqual({ title: "周报", items: ["核对", "汇总"], subtasks: ["发送", "跟进"] });
  expect(previewChecklist({ ...editor, title: " " }).valid).toBe(false);
  expect(previewChecklist({ ...editor, items: "  \n", subtasks: "" }).valid).toBe(false);
  expect(previewChecklist({ ...editor, items: "x".repeat(501) }).valid).toBe(false);
});

it("copies titles only, skipping inactive children and clearing completion state", () => {
  expect(previewChecklist(copyChecklist(snapshot)).draft).toEqual({
    title: "Release", items: ["Check tests"], subtasks: ["Publish", "Review"],
  });
  expect(snapshot.items[0]?.checked).toBe(true);
});

it("keeps the exact append request on network retry even after refresh, not for a new target or draft", () => {
  const draft = checklistPresets(true)[0]!;
  const pending = checklistApplication(draft, snapshot);
  const refreshed = { ...snapshot, version: snapshot.version + 1 };
  expect(checklistApplication({ ...draft }, refreshed, pending)).toEqual(pending);
  expect(checklistApplication(draft, refreshed).target?.expectedVersion).toBe(refreshed.version);
  expect(checklistApplication(draft, undefined, pending).requestId).not.toBe(pending.requestId);
  expect(checklistApplication({ ...draft, title: "New" }, refreshed, pending).requestId).not.toBe(pending.requestId);
});

it("separates valid standalone drafts from append limits, including missing child references", () => {
  const items = { title: "Full", items: Array(MAX_CHECKLIST_ITEMS).fill("Item").join("\n"), subtasks: "" };
  expect(previewChecklist(items, snapshot)).toMatchObject({ valid: true, tooMany: true });
  expect(previewChecklist(items)).toMatchObject({ valid: true, tooMany: false });
  const children = { title: "Full", items: "", subtasks: Array(MAX_SUBTASKS - 4).fill("Task").join("\n") };
  expect(previewChecklist(children, snapshot).tooMany).toBe(false);
  expect(previewChecklist({ ...children, subtasks: children.subtasks + "\nAnother" }, snapshot).tooMany).toBe(true);
});
