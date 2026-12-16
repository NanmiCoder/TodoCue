import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { LocalProtection } from "@todocue/engine";
import { API_PREFIX } from "@todocue/shared";
import type { AppOptions } from "./app.js";

const trashAction = z.object({ expectedVersion: z.number().int().positive() }).strict();
const purgeAction = trashAction.extend({ confirm: z.literal(true) });
const restoreAction = z.object({ confirm: z.literal(true), revision: z.string().min(1).max(128) }).strict();
const backupAction = z.object({}).strict().optional();
type Identified = { Params: { id: string } };

export function registerProtection(app: FastifyInstance, opts: AppOptions): void {
  const { engine } = opts;
  const protection = new LocalProtection(engine, () => !!opts.scheduler?.isTicking);
  app.addHook("onReady", async () => protection.start((message) => opts.logger?.warn(message)));
  app.addHook("onClose", async () => protection.stop());

  app.get(`${API_PREFIX}/protection`, async () => protection.status());
  app.post<Identified>(`${API_PREFIX}/trash/:id/restore`, async (req) => {
    const { expectedVersion } = trashAction.parse(req.body);
    return { task: engine.restoreTask(req.params.id, expectedVersion) };
  });
  app.delete<Identified>(`${API_PREFIX}/trash/:id`, async (req) => {
    const { expectedVersion } = purgeAction.parse(req.body);
    engine.purgeTask(req.params.id, expectedVersion);
    return { deleted: true, id: req.params.id };
  });
  app.post(`${API_PREFIX}/backups`, async (req, reply) => {
    backupAction.parse(req.body);
    const backup = await protection.backup();
    return reply.code(201).send({ backup });
  });
  app.post<Identified>(`${API_PREFIX}/backups/:id/restore`, async (req) => {
    const { revision } = restoreAction.parse(req.body);
    return { safety: await protection.restore(req.params.id, revision) };
  });
}
