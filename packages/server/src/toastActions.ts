import { createHash } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ToastActionStore } from "@todocue/engine";
import { API_PREFIX, TodoCueError } from "@todocue/shared";
import type { AppOptions } from "./app.js";

const requestBody = z.object({ ticket: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const invalid = () => TodoCueError.invalidState("Notification action is invalid or expired");

/** HTTP entry for notification buttons; tickets and their rules live in the engine's `ToastActionStore`. */
export function registerToastActions(app: FastifyInstance, opts: AppOptions): void {
  const { engine, notifier } = opts;
  const home = opts.doctorInfo().home;
  const scope = path.resolve(home).toLowerCase();
  const store = new ToastActionStore(engine, (ticket) => createHash("sha256").update(scope).update("\0").update(ticket).digest("hex"));

  notifier.bindToastActions?.(home, (payload) => (home ? store.grant(payload) : undefined));

  app.post(`${API_PREFIX}/toast-actions`, { bodyLimit: 256 }, async (req) => {
    const parsed = requestBody.safeParse(req.body);
    if (!home || !parsed.success || !req.headers.authorization?.startsWith("Bearer ")
      || req.url.includes("?") || req.headers["idempotency-key"] !== undefined) throw invalid();
    const result = store.redeem(parsed.data.ticket);
    if (result) return result;
    throw invalid();
  });
}
