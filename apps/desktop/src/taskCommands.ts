import type { Task } from "@todocue/shared";
import { client } from "./bridge.js";
import { reschedule, rescheduleUndoPatch, shiftDate, type RescheduleMode, type RescheduleUndo } from "./dates.js";
import { readRescheduleMode, rememberRescheduleMode } from "./reschedulePreference.js";

async function move(task: Task, date: string, mode: RescheduleMode = readRescheduleMode()) {
  const result = await client.updateTask(task.id, reschedule(task, date, mode));
  rememberRescheduleMode(mode);
  return result;
}

/**
 * Task mutations that more than one surface offers (the detail page and the row context menu).
 * Each is a bare runtime call; callers add their own busy state, refresh and error handling.
 */
export const taskCommands = {
  snooze: (task: Task, time: number | string = 10) =>
    client.snoozeTask(task.id, { expectedVersion: task.version, ...(typeof time === "number" ? { minutes: time } : { until: time }) }),
  reschedule: move,
  tomorrow: (task: Task, today: string, mode?: RescheduleMode) => move(task, shiftDate(today, 1), mode),
  undoReschedule: (action: RescheduleUndo) =>
    client.updateTask(action.taskId, rescheduleUndoPatch(action)),
  cancel: (task: Task) => client.cancelTask(task.id, { expectedVersion: task.version }),
  skip: (task: Task) => client.skipTask(task.id, { expectedVersion: task.version }),
  reopen: (task: Task) => client.reopenTask(task.id, { expectedVersion: task.version }),
  remove: (task: Task) => client.deleteTask(task.id, { expectedVersion: task.version }),
};
