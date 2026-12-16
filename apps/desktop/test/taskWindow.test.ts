import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Task } from "@todocue/shared";
import { TaskWindow } from "../src/TaskWindow.js";

function rows(count: number, dragging = false) {
  const tasks = Array.from({ length: count }, (_, index) => ({ id: String(index), title: `Task ${index}` } as Task));
  return renderToStaticMarkup(createElement(TaskWindow, {
    tasks, dragging, renderTask: task => createElement("button", { key: task.id }, task.title),
  }));
}

it("keeps small groups intact and limits the initial render of a long group", () => {
  expect(rows(0)).toBe("");
  expect(rows(48).match(/<button>/g)).toHaveLength(48);
  const long = rows(1000);
  expect(long.match(/<button>/g)).toHaveLength(24);
  expect(long).toContain("Task 23");
  expect(long).not.toContain("Task 24");
  expect(long).toContain("height:672px");
});

it("exposes all drop targets while dragging", () => {
  expect(rows(101, true).match(/<button>/g)).toHaveLength(101);
});
