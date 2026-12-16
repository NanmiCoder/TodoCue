import { z } from "zod";

const control = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const singleLine = z.string().trim().min(1).max(4096).refine(value => !control.test(value));

export function workflowUrl(value: string): boolean {
  if (!/^https:\/\/[^/]/i.test(value) || /[\s\\]/.test(value) || control.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function workflowPath(value: string): boolean {
  if (control.test(value) || value.split(/[\\/]/).includes("..")) return false;
  if (value.startsWith("/")) return !value.startsWith("//") && !/\\/.test(value);
  return /^[a-z]:[\\/]/i.test(value) && !/[<>:"|?*]/.test(value.slice(2)) &&
    !value.slice(3).split(/[\\/]/).some(part => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(part));
}

const path = singleLine.refine(workflowPath, "Expected an absolute local path");
const link = singleLine.refine(workflowUrl, "Expected an HTTPS URL without credentials");
const section = z.string().trim().min(1).max(4000);

export const WorkflowContext = z.object({
  directory: path.optional(),
  repository: singleLine.refine(value => workflowPath(value) || workflowUrl(value), "Expected a local repository or HTTPS URL").optional(),
  branch: singleLine.refine(value => /^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,254}$/u.test(value) &&
    !value.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock") || part.includes(".."))).optional(),
  file: path.optional(),
  line: z.number().int().min(1).max(2147483647).optional(),
  conversationUrl: link.optional(),
  webUrl: link.optional(),
  progress: section.optional(),
  blockers: section.optional(),
  nextStep: section.optional(),
}).strict().refine(context => !context.line || !!context.file, { path: ["line"], message: "Line requires a file" });
export type WorkflowContext = z.infer<typeof WorkflowContext>;

export const WorkflowEventKind = z.enum(["build", "test", "pr", "file", "reply"]);
export type WorkflowEventKind = z.infer<typeof WorkflowEventKind>;

export const WorkflowPatch = z.object({
  expectedVersion: z.number().int().nonnegative(),
  context: WorkflowContext.optional(),
  wait: WorkflowEventKind.nullable().optional(),
}).strict().refine(change => change.context !== undefined || change.wait !== undefined, "Specify context or wait");
export type WorkflowPatch = z.infer<typeof WorkflowPatch>;

export const WorkflowSignal = z.object({ waitId: z.uuid(), kind: WorkflowEventKind }).strict();
export type WorkflowSignal = z.infer<typeof WorkflowSignal>;

export interface WorkflowWait extends WorkflowSignal {
  receivedAt: string | null;
  status: "waiting" | "received" | "quiet" | "submitted" | "failed";
}

export interface TaskWorkflow {
  version: number;
  context: WorkflowContext;
  wait: WorkflowWait | null;
}
