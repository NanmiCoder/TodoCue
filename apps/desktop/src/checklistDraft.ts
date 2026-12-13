import {
  ChecklistDraft, MAX_CHECKLIST_ITEMS, MAX_SUBTASKS, type ApplyChecklist, type ChecklistSnapshot,
} from "@todocue/shared";

export interface ChecklistEditor {
  title: string;
  items: string;
  subtasks: string;
}

export function checklistPresets(en: boolean): ChecklistDraft[] {
  return en ? [
    { title: "Workday", items: ["Review deadlines", "Choose three priorities", "Block focus time"], subtasks: ["Send end-of-day update"] },
    { title: "Meeting prep", items: ["Confirm attendees and time", "Share the agenda", "Prepare discussion points"], subtasks: ["Circulate decisions and action items"] },
    { title: "Weekly report", items: ["Gather results and metrics", "Summarize blockers", "List next week’s priorities"], subtasks: ["Draft weekly report", "Review and send report"] },
    { title: "Release", items: ["Confirm release scope", "Check test results", "Verify rollback plan", "Review release notes"], subtasks: ["Publish release", "Verify production health"] },
  ] : [
    { title: "工作日", items: ["查看截止日期", "选出今日最重要的三件事", "预留专注时间"], subtasks: ["发送下班前工作小结"] },
    { title: "会议准备", items: ["确认参会人和时间", "共享会议议程", "整理讨论要点"], subtasks: ["同步决议和待办事项"] },
    { title: "周报", items: ["汇总本周成果和数据", "梳理风险和阻碍", "列出下周重点"], subtasks: ["撰写周报", "审核并发送周报"] },
    { title: "版本发布", items: ["确认发布范围", "检查测试结果", "核对回滚方案", "校对发布说明"], subtasks: ["发布新版本", "验证线上运行状态"] },
  ];
}

export function editChecklist(draft: ChecklistDraft): ChecklistEditor {
  return { title: draft.title, items: draft.items.join("\n"), subtasks: draft.subtasks.join("\n") };
}

export function copyChecklist(snapshot: ChecklistSnapshot): ChecklistEditor {
  return editChecklist({
    title: snapshot.task.title,
    items: snapshot.items.map((item) => item.title),
    subtasks: snapshot.subtasks.filter((child) => child.status === "todo" || child.status === "done").map((child) => child.title),
  });
}

function lines(text: string) {
  return text.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
}

export function previewChecklist(editor: ChecklistEditor, snapshot?: ChecklistSnapshot) {
  const draft = { title: editor.title.trim(), items: lines(editor.items), subtasks: lines(editor.subtasks) };
  const tooMany = draft.items.length + (snapshot?.items.length ?? 0) > MAX_CHECKLIST_ITEMS
    || draft.subtasks.length + (snapshot ? snapshot.subtasks.length + snapshot.unavailableSubtaskIds.length : 0) > MAX_SUBTASKS;
  return { draft, valid: ChecklistDraft.safeParse(draft).success, tooMany };
}

export function checklistApplication(template: ChecklistDraft, list?: ChecklistSnapshot, pending?: ApplyChecklist): ApplyChecklist {
  if (pending && pending.target?.taskId === list?.task.id && JSON.stringify(pending.template) === JSON.stringify(template)) {
    return pending;
  }
  return {
    template,
    requestId: crypto.randomUUID(),
    target: list ? { taskId: list.task.id, expectedVersion: list.version, expectedTaskVersion: list.task.version } : undefined,
  };
}
