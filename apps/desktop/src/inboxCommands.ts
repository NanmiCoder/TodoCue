import type { InboxBatchInput, InboxBatchResult, InboxUndoResult, Task } from "@todocue/shared";
import { rescheduleUndo, type RescheduleMode, type RescheduleUndo } from "./dates.js";
import { batchReschedule } from "./inboxModel.js";
import { taskCommands } from "./taskCommands.js";
import { workspaceRequest } from "./workspace.js";

export type InboxChange = InboxBatchInput | { action: "reschedule"; tasks: Task[]; date: string; mode: RescheduleMode };
export type InboxUndo = RescheduleUndo | { kind: "batch"; token: string };

export async function applyInboxChange(input: InboxChange): Promise<{ count: number; undo: InboxUndo }> {
  if (input.action === "reschedule") {
    const { tasks, date, mode } = input;
    if (tasks.length === 1) {
      const before = tasks[0]!;
      const { task } = await taskCommands.reschedule(before, date, mode);
      return { count: 1, undo: rescheduleUndo(before, task) };
    }
    input = batchReschedule(tasks, date, mode);
  }
  const { count, undoToken } = await workspaceRequest<InboxBatchResult>("POST", "/inbox/batch", input);
  return { count, undo: { kind: "batch", token: undoToken } };
}

export async function undoInboxChange(action: InboxUndo): Promise<InboxUndoResult> {
  if (action.kind === "batch") return workspaceRequest("POST", "/inbox/undo", { token: action.token });
  const { task } = await taskCommands.undoReschedule(action);
  return { count: 1, expiredReminders: action.reminderAt && !task.reminderAt ? 1 : 0 };
}
