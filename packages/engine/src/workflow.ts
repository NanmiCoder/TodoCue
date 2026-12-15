import { randomUUID } from "node:crypto";
import { TodoCueError, type TaskWorkflow, type WorkflowPatch, type WorkflowSignal, type WorkflowWait } from "@todocue/shared";
import type { TaskEngine } from "./engine.js";
import { reminderPolicyState } from "./reminderPolicy.js";

interface WorkflowRow {
  version: number;
  context: string;
  wait_data: string | null;
}

export type WorkflowClaim =
  | { triggered: false; status: WorkflowWait["status"] }
  | { triggered: true; status: "quiet" | "received"; privacy: boolean; title: string };

/**
 * A task's agent workflow context and its single external-event wait (`task_workflows`).
 * Closing the task clears the wait through the `close_task_workflow_wait` trigger.
 */
export class WorkflowStore {
  constructor(private readonly engine: TaskEngine, private readonly home: string | undefined) {}

  read(id: string): TaskWorkflow {
    const row = this.engine.statement("SELECT version, context, wait_data FROM task_workflows WHERE task_id = ?").get(id) as WorkflowRow | undefined;
    if (!row) return { version: 0, context: {}, wait: null };
    return { version: row.version, context: JSON.parse(row.context), wait: row.wait_data ? JSON.parse(row.wait_data) : null };
  }

  private save(id: string, current: TaskWorkflow, wait: WorkflowWait | null): TaskWorkflow {
    const result = { version: current.version + 1, context: current.context, wait };
    this.engine.statement(`INSERT INTO task_workflows (task_id, version, context, wait_data) VALUES (?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET version = excluded.version, context = excluded.context, wait_data = excluded.wait_data`)
      .run(id, result.version, JSON.stringify(result.context), wait ? JSON.stringify(wait) : null);
    this.engine.emit("task.updated", id);
    return result;
  }

  get(id: string): TaskWorkflow {
    this.engine.getTask(id);
    return this.read(id);
  }

  patch(id: string, patch: WorkflowPatch): TaskWorkflow {
    return this.engine.tx(() => {
      const task = this.engine.getTask(id);
      const current = this.read(id);
      if (current.version !== patch.expectedVersion) throw TodoCueError.conflict(id, patch.expectedVersion, current.version);
      if (patch.wait && task.status !== "todo") throw TodoCueError.invalidState("Only open tasks can wait for events");
      if (patch.context) current.context = patch.context;
      const wait = patch.wait === undefined ? current.wait : patch.wait === null ? null : {
        waitId: randomUUID(), kind: patch.wait, status: "waiting" as const, receivedAt: null,
      };
      return this.save(id, current, wait);
    });
  }

  /** Records that the awaited event arrived; quiet hours or focus hold the notification back. */
  claim(id: string, signal: WorkflowSignal): WorkflowClaim {
    return this.engine.tx(() => {
      const task = this.engine.getTask(id);
      const current = this.read(id);
      const wait = current.wait;
      if (task.status !== "todo" || !wait || wait.waitId !== signal.waitId || wait.kind !== signal.kind) {
        throw TodoCueError.invalidState("No matching wait for this task");
      }
      if (wait.status !== "waiting") return { triggered: false, status: wait.status };
      const { busy, privacy } = reminderPolicyState(this.home, this.engine.now());
      const status = busy ? "quiet" : "received";
      this.save(id, current, { ...wait, status, receivedAt: this.engine.nowIso() });
      return { triggered: true, status, privacy, title: task.title };
    });
  }

  /** Stores the delivery outcome, unless the wait was replaced or closed meanwhile. */
  settle(id: string, waitId: string, status: "submitted" | "failed"): void {
    this.engine.tx(() => {
      const current = this.read(id);
      if (current.wait?.waitId === waitId && current.wait.status === "received") {
        this.save(id, current, { ...current.wait, status });
      }
    });
  }
}
