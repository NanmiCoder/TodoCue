import type { FastifyInstance } from "fastify";
import { applyInboxBatch, currentInboxReminders, undoInboxBatch, type TaskEngine } from "@todocue/engine";
import { API_PREFIX, InboxBatchInput, InboxUndoInput } from "@todocue/shared";

/** HTTP routes for the reminder inbox; the rules live in the engine (`inbox.ts`). */
export function registerInbox(app: FastifyInstance, { engine }: { engine: TaskEngine }): void {
  const path = `${API_PREFIX}/inbox`;
  app.get(path, async () => ({ reminders: currentInboxReminders(engine) }));
  app.post(`${path}/batch`, async request => applyInboxBatch(engine, InboxBatchInput.parse(request.body)));
  app.post(`${path}/undo`, async request => undoInboxBatch(engine, InboxUndoInput.parse(request.body)));
}
