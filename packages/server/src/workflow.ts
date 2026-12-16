import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { notificationContent, WorkflowStore } from "@todocue/engine";
import { API_PREFIX, ErrorCodes, TodoCueError, WorkflowPatch, WorkflowSignal, type WorkflowEventKind } from "@todocue/shared";
import type { AppOptions } from "./app.js";

const descriptions: Record<WorkflowEventKind, [string, string]> = {
  build: ["构建已结束", "Build finished"],
  test: ["测试已结束", "Tests finished"],
  pr: ["PR 已合并", "Pull request merged"],
  file: ["文件已生成", "File generated"],
  reply: ["已收到回复", "Reply received"],
};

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

  const store = new WorkflowStore(engine, opts.doctorInfo().home);

  type Params = { Params: { id: string } };
  app.get<Params>(route, { onRequest }, async ({ params: { id } }) => store.get(id));

  app.patch<Params>(route, { onRequest, bodyLimit: 192 * 1024 }, async ({ params: { id }, body }) => {
    const patch = WorkflowPatch.parse(body);
    return store.patch(id, patch);
  });

  app.post<Params>(`${route}/events`, { onRequest, bodyLimit: 1024 }, async ({ params: { id }, body }) => {
    const signal = WorkflowSignal.parse(body);
    const claim = store.claim(id, signal);
    if (!claim.triggered || claim.status === "quiet") return { triggered: claim.triggered, status: claim.status };

    const [chinese, english] = descriptions[signal.kind];
    let status: "submitted" | "failed" = "submitted";
    try {
      await notifier.deliver(notificationContent({
        id: `workflow-${signal.waitId}`, taskId: id, title: claim.title, body: chinese, english: { body: english },
      }, claim.privacy));
    } catch {
      status = "failed";
    }
    store.settle(id, signal.waitId, status);
    return { triggered: true, status };
  });
}
