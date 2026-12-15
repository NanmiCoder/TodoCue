import type { FastifyInstance } from "fastify";
import { ChecklistStore } from "@todocue/engine";
import { API_PREFIX, ApplyChecklist, ChangeChecklist, ChangeChecklistTemplate } from "@todocue/shared";
import type { AppOptions } from "./app.js";

/** HTTP routes for checklists; the rules live in the engine's `ChecklistStore`. */
export function registerChecklists(app: FastifyInstance, { engine }: Pick<AppOptions, "engine">) {
  const store = new ChecklistStore(engine);
  const templatesUrl = `${API_PREFIX}/checklists/templates`;
  const listUrl = `${API_PREFIX}/tasks/:id/checklist`;
  app.get(templatesUrl, async () => store.templates());
  app.patch(templatesUrl, async (request) => {
    const input = ChangeChecklistTemplate.parse(request.body);
    return engine.tx(() => store.changeTemplate(input));
  });
  app.post(`${API_PREFIX}/checklists/apply`, async (request) => {
    const input = ApplyChecklist.parse(request.body);
    return engine.tx(() => store.apply(input));
  });
  app.get<{ Params: { id: string } }>(listUrl, async (request) => engine.tx(() => store.snapshot(request.params.id)));
  app.patch<{ Params: { id: string } }>(listUrl, async (request) => {
    const input = ChangeChecklist.parse(request.body);
    return engine.tx(() => store.change(request.params.id, input));
  });
}
