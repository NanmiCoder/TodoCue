import type { ActivityEntry } from "@todocue/shared";

/** CLI and MCP writes grouped into batches: one origin, no pause longer than `gapMs` inside. */
export interface ActivityBatch {
  origin: string;
  entries: ActivityEntry[];
  from: string;
  to: string;
}

export function activityBatches(entries: ActivityEntry[], gapMs = 10 * 60_000): ActivityBatch[] {
  const batches: ActivityBatch[] = [];
  for (const entry of [...entries].sort((a, b) => a.id - b.id)) {
    const last = batches.at(-1);
    if (last && last.origin === entry.origin && Date.parse(entry.at) - Date.parse(last.to) <= gapMs) {
      last.entries.push(entry);
      last.to = entry.at;
    } else batches.push({ origin: entry.origin, entries: [entry], from: entry.at, to: entry.at });
  }
  return batches.reverse();
}

/** "Claude Code (MCP)", "命令行" — how an origin reads. */
export function originLabel(origin: string, language: string): string {
  const en = language === "en";
  if (origin === "cli") return en ? "Command line" : "命令行";
  const name = origin.replace(/^mcp:?/, "").trim();
  return name ? `${name} (MCP)` : en ? "An MCP client" : "MCP 客户端";
}

/** What "break into steps with AI" puts on the clipboard: a request any MCP-connected assistant can act on. */
export function splitPrompt(task: { id: string; title: string; notes?: string | null }, language: string): string {
  return language === "en"
    ? [`Use TodoCue to break the task “${task.title}” (${task.id}) into 3–7 concrete steps.`,
      "Each step is one short line starting with a verb. Show them to me first; after I confirm, add them with todocue_add_checklist_items."].join("\n")
    : [`用 TodoCue 把任务「${task.title}」（${task.id}）拆成 3 到 7 个具体步骤。`,
      "每步一行、以动词开头、一次能做完。先列给我看，我确认后再用 todocue_add_checklist_items 写回这个任务。"].join("\n");
}

/** The https links in a task's notes (at most three, deduplicated), for "open" buttons. */
export function noteLinks(notes: string | null | undefined): { url: string; host: string }[] {
  const seen = new Set<string>();
  const links: { url: string; host: string }[] = [];
  for (const match of (notes ?? "").matchAll(/https:\/\/[^\s<>"“”，。；！？、（）]+/gi)) {
    const url = match[0].replace(/[.,;!?)]+$/, "");
    if (!URL.canParse(url) || seen.has(url)) continue;
    seen.add(url);
    links.push({ url, host: new URL(url).hostname.replace(/^www\./, "") });
    if (links.length === 3) break;
  }
  return links;
}

export function isAgentOrigin(origin: string | null | undefined): boolean {
  return !!origin && origin.startsWith("mcp");
}

const verbs: Record<string, [string, string]> = {
  create: ["新建", "Created"], create_series: ["新建重复任务", "Created series"], update: ["修改", "Edited"],
  delete: ["删除", "Deleted"], complete: ["完成", "Completed"], reopen: ["重新打开", "Reopened"],
  cancel: ["不做了", "Dropped"], skip: ["跳过", "Skipped"], snooze: ["延后提醒", "Snoozed"],
  stop_series: ["停止重复", "Stopped series"], periodic: ["改了周期提醒", "Changed a periodic reminder"],
  checklist: ["改了子清单", "Changed a checklist"],
};
export function activityVerb(action: string, language: string): string {
  return verbs[action]?.[language === "en" ? 1 : 0] ?? action;
}
