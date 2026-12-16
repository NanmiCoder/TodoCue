import { z } from "zod";
import { CreateTaskInput, type Task } from "./schemas.js";

export const MAX_CHECKLIST_ITEMS = 100;
export const MAX_SUBTASKS = 50;
export const MAX_CHECKLIST_TEMPLATES = 50;

const title = CreateTaskInput.shape.title.regex(/^[^\r\n]+$/);
const version = z.number().int().nonnegative();
const taskId = z.string().min(1).max(100);
const target = { expectedVersion: version, expectedTaskVersion: version.positive() };
const content = {
  title,
  items: z.array(title).max(MAX_CHECKLIST_ITEMS),
  subtasks: z.array(title).max(MAX_SUBTASKS),
};

export const ChecklistDraft = z.object(content).strict().refine(
  (draft) => draft.items.length + draft.subtasks.length > 0,
  "Add at least one checklist item or subtask",
);
export type ChecklistDraft = z.infer<typeof ChecklistDraft>;

export const ChecklistItem = z.object({ id: z.uuid(), title, checked: z.boolean() }).strict();
export type ChecklistItem = z.infer<typeof ChecklistItem>;

export const ChecklistTemplates = z.object({
  version,
  templates: z.array(ChecklistDraft.safeExtend({ id: z.uuid() })).max(MAX_CHECKLIST_TEMPLATES),
}).strict();
export type ChecklistTemplates = z.infer<typeof ChecklistTemplates>;

export const ChangeChecklistTemplate = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), expectedVersion: version, id: z.uuid().optional(), template: ChecklistDraft }).strict(),
  z.object({ action: z.literal("delete"), expectedVersion: version, id: z.uuid() }).strict(),
]);
export type ChangeChecklistTemplate = z.infer<typeof ChangeChecklistTemplate>;

export const ApplyChecklist = z.object({
  template: ChecklistDraft,
  target: z.object({ taskId, ...target }).strict().optional(),
  requestId: z.uuid().optional(),
}).strict();
export type ApplyChecklist = z.infer<typeof ApplyChecklist>;

export const ChangeChecklist = z.discriminatedUnion("action", [
  z.object({ ...target, action: z.literal("add"), title }).strict(),
  z.object({ ...target, action: z.literal("rename"), id: z.uuid(), title }).strict(),
  z.object({ ...target, action: z.literal("check"), id: z.uuid(), checked: z.boolean() }).strict(),
  z.object({ ...target, action: z.literal("remove"), id: z.uuid() }).strict(),
  z.object({ ...target, action: z.literal("addSubtask"), title }).strict(),
  z.object({ ...target, action: z.literal("detach"), id: taskId }).strict(),
  z.object({ ...target, action: z.literal("checkSubtask"), id: taskId, checked: z.boolean(), expectedChildVersion: version.positive() }).strict(),
]);
export type ChangeChecklist = z.infer<typeof ChangeChecklist>;

export interface ChecklistSnapshot {
  task: Task;
  version: number;
  items: ChecklistItem[];
  subtasks: Task[];
  unavailableSubtaskIds: string[];
  progress: { done: number; total: number };
}
