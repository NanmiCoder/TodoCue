import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "@todocue/client";
import { INBOX_BATCH_LIMIT, InboxBatchInput, type InboxReminder, type Task } from "@todocue/shared";
import { Inbox } from "../src/Inbox.js";
import { applyInboxChange, undoInboxChange } from "../src/inboxCommands.js";
import {
  batchReschedule, batchTarget, batchUpdate, clearPlan, filterInbox, inInbox, inboxRows, moveToInbox, staleSelection,
} from "../src/inboxModel.js";

const client = vi.hoisted(() => ({ createTask: vi.fn(), updateTask: vi.fn(), request: vi.fn() }));
vi.mock("../src/bridge.js", () => ({ client }));
vi.mock("../src/reschedulePreference.js", () => ({ readRescheduleMode: () => "reminder", rememberRescheduleMode: vi.fn() }));

const start = "2026-03-01T00:00:00.000Z";
const idea: Task = {
  id: "idea", version: 4, title: "Sketch a mural", status: "todo", project: "Studio", notes: "窗边", priority: "none",
  timezone: "America/New_York", createdAt: start, updatedAt: start, completedAt: null, estimateMinutes: null,
  scheduledDate: null, scheduledAt: null, dueDate: null, dueAt: null, reminderAt: null, seriesId: null,
  occurrenceDate: null, attachments: [],
};
const call: Task = {
  ...idea, id: "call", title: "Phone the studio", scheduledAt: "2026-03-07T16:00:00.000Z",
  dueDate: "2026-03-08", reminderAt: "2026-03-07T15:00:00.000Z",
};
const reminder: InboxReminder = {
  id: "current", taskId: call.id, fireAt: call.reminderAt!, status: "submitted", kind: "submitted", attempts: 1,
  lastError: null, submittedAt: call.reminderAt, channel: "notification", createdAt: start, updatedAt: start,
};

describe("desktop inbox", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("keeps deadline-only and reminder-only tasks in Unscheduled but not Inbox, and excludes closed tasks", () => {
    const tasks: Task[] = [idea, call, { ...idea, id: "due", dueDate: call.dueDate },
      { ...idea, id: "alarm", reminderAt: call.reminderAt }, { ...idea, id: "gone", status: "cancelled" },
      { ...idea, id: "finished", status: "done" }, { ...idea, id: "skipped", status: "skipped" }];
    const all = inboxRows("batch", tasks, [], "");
    expect(all).toHaveLength(4);
    expect(filterInbox(all, "unplanned").map(row => row.task.id)).toEqual(["idea", "due", "alarm"]);
    expect(inboxRows("inbox", tasks, [], "")).toEqual([{ task: idea }]);
    expect(inInbox({ ...call, ...clearPlan })).toBe(false);
    expect(inInbox({ ...call, ...moveToInbox })).toBe(true);
    expect(clearPlan).toEqual({ scheduledAt: null, scheduledDate: null });
    expect(moveToInbox).toEqual({ ...clearPlan, dueAt: null, dueDate: null, reminderAt: null });
  });

  it("searches projects, titles and notes, matching each current reminder only once", () => {
    const history: InboxReminder[] = [{ ...reminder, fireAt: start }, { ...reminder, status: "cancelled" }, reminder, reminder];
    for (const search of [" STUDIO ", "Phone", "窗边"]) {
      const rows = inboxRows("reminders", [call, idea], history, search);
      expect(filterInbox(rows, "submitted")).toEqual([{ task: call, reminder }]);
      expect(filterInbox(rows, "missed")).toEqual([]);
    }
    expect(inboxRows("reminders", [call], history, "not in notes")).toEqual([]);
    expect(inboxRows("reminders", [{ ...call, status: "done" }], history, "")).toEqual([]);
  });

  it("blocks stale selections after external edits, removed rows or reminder transitions", () => {
    const selected = [{ task: call, reminder }];
    expect(staleSelection(selected, [{ task: idea }, ...selected])).toBe(false);
    expect(staleSelection(selected, [])).toBe(true);
    expect(staleSelection(selected, [{ task: { ...call, version: 5 }, reminder }])).toBe(true);
    expect(staleSelection(selected, [{ task: call, reminder: { ...reminder, id: "new" } }])).toBe(true);
    expect(staleSelection(selected, [{ task: call, reminder: { ...reminder, kind: "failed" } }])).toBe(true);
  });

  it("sends versioned patches using the selected calendar-day policy for each task", () => {
    const plan = { scheduledAt: "2026-03-09T15:00:00.000Z", scheduledDate: null };
    const linked = { ...plan, reminderAt: "2026-03-09T14:00:00.000Z" };
    for (const policy of ["plan", "reminder", "all"] as const) {
      const operation = batchReschedule([idea, call], "2026-03-09", policy, Date.parse(start));
      expect(InboxBatchInput.parse(operation)).toEqual({ action: "update", items: [
        { id: idea.id, expectedVersion: 4, patch: { scheduledAt: null, scheduledDate: "2026-03-09" } },
        { id: call.id, expectedVersion: 4, patch: policy === "plan" ? plan : policy === "reminder" ? linked :
          { ...linked, dueDate: "2026-03-10", dueAt: null } },
      ] });
    }
  });

  it("uses the task command for a single reschedule and undoes against the returned version without reviving expired reminders", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-08T12:00:00Z"));
    const moved = { ...call, scheduledAt: "2026-03-09T15:00:00.000Z", reminderAt: "2026-03-09T14:00:00.000Z", dueDate: "2026-03-10", version: 7 };
    try {
      client.updateTask.mockResolvedValueOnce({ task: moved }).mockResolvedValueOnce({ task: { ...call, reminderAt: null, version: 8 } });
      const { undo } = await applyInboxChange({ action: "reschedule", tasks: [call], date: "2026-03-09", mode: "all" });
      expect(client.updateTask).toHaveBeenCalledWith(call.id, expect.objectContaining({
        expectedVersion: call.version, scheduledAt: moved.scheduledAt, reminderAt: moved.reminderAt, dueDate: moved.dueDate,
      }));
      expect(undo).toMatchObject({ kind: "reschedule", taskId: call.id, expectedVersion: 7, reminderAt: call.reminderAt });
      expect(await undoInboxChange(undo)).toEqual({ count: 1, expiredReminders: 1 });
      expect(client.updateTask).toHaveBeenLastCalledWith(call.id, expect.objectContaining({
        expectedVersion: 7, scheduledAt: call.scheduledAt, reminderAt: null, dueDate: call.dueDate,
      }));
      expect(client.request).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("submits a multi-selection once, propagates conflicts and undoes only with the batch token", async () => {
    const change = { action: "reschedule" as const, tasks: [idea, call], date: "2026-03-09", mode: "plan" as const };
    const conflict = new Error("VERSION_CONFLICT");
    client.request.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ count: 2, undoToken: "last" })
      .mockResolvedValueOnce({ count: 2, expiredReminders: 0 });
    await expect(applyInboxChange(change)).rejects.toBe(conflict);
    expect(client.request).toHaveBeenCalledTimes(1);
    const { undo } = await applyInboxChange(change);
    expect(client.request).toHaveBeenLastCalledWith("POST", "/inbox/batch", batchReschedule([idea, call], change.date, change.mode));
    expect(await undoInboxChange(undo)).toEqual({ count: 2, expiredReminders: 0 });
    expect(client.request).toHaveBeenLastCalledWith("POST", "/inbox/undo", { token: "last" });
    expect(client.updateTask).not.toHaveBeenCalled();
  });

  it("accepts only bounded, unique batches of allowed changes", () => {
    const target = batchTarget(call);
    for (const patch of [{ project: "Studio" }, { project: null }, { priority: "high" } as const]) {
      expect(InboxBatchInput.parse(batchUpdate([call], patch))).toEqual({ action: "update", items: [{ ...target, patch }] });
    }
    for (const patch of [{}, { title: "Not editable here" }, { priority: "invalid" }, { status: "cancelled" }]) {
      expect(InboxBatchInput.safeParse({ action: "update", items: [{ ...target, patch }] }).success).toBe(false);
    }
    const large = Array.from({ length: INBOX_BATCH_LIMIT + 1 }, (_, index) => ({ ...target, id: String(index) }));
    for (const items of [[], [target, target], large]) {
      expect(InboxBatchInput.safeParse({ action: "complete", items }).success).toBe(false);
    }
  });

  it("renders the bilingual workspace without exposing deleted titles or confusing Inbox with Trash", () => {
    const board = { all: [idea, call, { ...idea, title: "Removed title", status: "cancelled" }], context: { today: "2026-03-01" } } as Board;
    const actions = { board, refresh: vi.fn(), openTask: vi.fn(), startFocus: vi.fn() };
    const capture = renderToStaticMarkup(createElement(Inbox, { ...actions, language: "en", mode: "inbox" }));
    expect(capture).toContain("not Trash");
    expect(capture).toContain(idea.title);
    expect(capture).not.toContain(call.title);
    expect(capture).not.toContain("Removed title");
    const batch = renderToStaticMarkup(createElement(Inbox, { ...actions, language: "zh-CN", mode: "batch" }));
    expect(batch).toContain("未排期");
    expect(batch).toContain("暂存");
    expect(batch).toContain(call.title);
    const center = renderToStaticMarkup(createElement(Inbox, { ...actions, language: "zh-CN", mode: "reminders" }));
    for (const label of ["错过", "已通知未完成", "已延后", "发送失败", "重试中", "待发送"]) expect(center).toContain(label);
  });
});
