import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { client } from "./bridge.js";

export interface WorkspaceProps {
  board: Board;
  language: "en" | "zh-CN";
  refresh: () => void;
  openTask: (task: Task) => void;
  startFocus: (task: Task) => void;
  task?: Task;
}

export function workspaceRequest<Result>(method: string, path: string, body?: unknown): Promise<Result> {
  return client.request<Result>(method, path, body);
}

export async function saveEstimate(taskId: string, minutes: number): Promise<void> {
  await workspaceRequest("PUT", `/focus/estimates/${encodeURIComponent(taskId)}`, { minutes });
}
