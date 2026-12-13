import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { notificationContent, reminderPolicyState } from "@todocue/engine";
import {
  API_PREFIX, ErrorCodes, TodoCueError, WorkflowPatch, WorkflowSignal,
  type TaskWorkflow, type WorkflowEventKind, type WorkflowWait,
} from "@todocue/shared";
import type { AppOptions } from "./app.js";

const descriptions: Record<WorkflowEventKind, [string, string]> = {
  build: ["构建已结束", "Build finished"],
  test: ["测试已结束", "Tests finished"],
  pr: ["PR 已合并", "Pull request merged"],
  file: ["文件已生成", "File generated"],
  reply: ["已收到回复", "Reply received"],
};

interface WorkflowRow {
  version: number;
  context: string;
  wait_data: string | null;
}

export function registerWorkflow(app: FastifyInstance, opts: AppOptions): void {
  const { engine, notifier } = opts;
  const route = `${API_PREFIX}/tasks/:id/workflow`;
  const bearer = Buffer.from(`Bearer ${opts.token}`);
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "private, no-store");
    const header = Buffer.from(request.headers.authorization ?? "");
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip) || !opts.token ||
        header.length !== bearer.length || !timingSafeEqual(header, bearer)) {
      throw new TodoCueError(ErrorCodes.UNAUTHORIZED, "Local Bearer authentication required");
    }
  };

  engine.db.exec(`
    CREATE TABLE IF NOT EXISTS task_workflows (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      context TEXT NOT NULL,
      wait_data TEXT
    );
    CREATE TRIGGER IF NOT EXISTS close_task_workflow_wait AFTER UPDATE OF status ON tasks
      WHEN NEW.status <> 'todo'
      BEGIN
        UPDATE task_workflows SET wait_data = NULL, version = version + 1
        WHERE task_id = NEW.id AND wait_data IS NOT NULL;
      END;
  `);
  const select = engine.db.prepare("SELECT version, context, wait_data FROM task_workflows WHERE task_id = ?");
  const store = engine.db.prepare(`
    INSERT INTO task_workflows (task_id, version, context, wait_data) VALUES (?, ?, ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET version = excluded.version, context = excluded.context, wait_data = excluded.wait_data
  `);
  const read = (id: string): TaskWorkflow => {
    const row = select.get(id) as WorkflowRow | undefined;
    if (!row) return { version: 0, context: {}, wait: null };
    return { version: row.version, context: JSON.parse(row.context), wait: row.wait_data ? JSON.parse(row.wait_data) : null };
  };
  const save = (id: string, current: TaskWorkflow, wait: WorkflowWait | null): TaskWorkflow => {
    const result = { version: current.version + 1, context: current.context, wait };
    store.run(id, result.version, JSON.stringify(result.context), wait ? JSON.stringify(wait) : null);
    engine.emit("task.updated", id);
    return result;
  };

  type Params = { Params: { id: string } };
  app.get<Params>(route, { onRequest }, async ({ params: { id } }) => {
    engine.getTask(id);
    return read(id);
  });

  app.patch<Params>(route, { onRequest, bodyLimit: 192 * 1024 }, async ({ params: { id }, body }) => {
    const patch = WorkflowPatch.parse(body);
    return engine.tx(() => {
      const task = engine.getTask(id);
      const current = read(id);
      if (current.version !== patch.expectedVersion) throw TodoCueError.conflict(id, patch.expectedVersion, current.version);
      if (patch.wait && task.status !== "todo") throw TodoCueError.invalidState("Only open tasks can wait for events");
      if (patch.context) current.context = patch.context;
      const wait = patch.wait === undefined ? current.wait : patch.wait === null ? null : {
        waitId: randomUUID(), kind: patch.wait, status: "waiting" as const, receivedAt: null,
      };
      return save(id, current, wait);
    });
  });

  app.post<Params>(`${route}/events`, { onRequest, bodyLimit: 1024 }, async ({ params: { id }, body }) => {
    const signal = WorkflowSignal.parse(body);
    const claim = engine.tx(() => {
      const task = engine.getTask(id);
      const current = read(id);
      const wait = current.wait;
      if (task.status !== "todo" || !wait || wait.waitId !== signal.waitId || wait.kind !== signal.kind) {
        throw TodoCueError.invalidState("No matching wait for this task");
      }
      if (wait.status !== "waiting") return { triggered: false as const, status: wait.status };
      const { busy, privacy } = reminderPolicyState(opts.doctorInfo().home, engine.now());
      const status = busy ? "quiet" : "received";
      save(id, current, { ...wait, status, receivedAt: engine.nowIso() });
      return { triggered: true as const, status, privacy, title: task.title };
    });
    if (!claim.triggered || claim.status === "quiet") return { triggered: claim.triggered, status: claim.status };

    const [chinese, english] = descriptions[signal.kind];
    let status: WorkflowWait["status"] = "submitted";
    try {
      await notifier.deliver(notificationContent({
        id: `workflow-${signal.waitId}`, taskId: id, title: claim.title, body: chinese, english: { body: english },
      }, claim.privacy));
    } catch {
      status = "failed";
    }
    engine.tx(() => {
      const current = read(id);
      if (current.wait?.waitId === signal.waitId && current.wait.status === "received") {
        save(id, current, { ...current.wait, status });
      }
    });
    return { triggered: true, status };
  });
}
