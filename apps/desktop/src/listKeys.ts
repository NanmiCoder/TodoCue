/**
 * Single-key list control (no modifier, focus not in a text field): move with j/k or the arrows,
 * act on the focused task with one letter, 1–3 to switch views, / to type, ? for the key card.
 * Pure mapping, so every key is testable without a window.
 */
export type ListKey =
  | { kind: "move"; by: 1 | -1 }
  | { kind: "task"; action: "complete" | "snooze" | "tomorrow" | "edit" | "cancel" | "requestDelete" }
  | { kind: "view"; view: "today" | "upcoming" | "all" }
  | { kind: "type" }
  | { kind: "help" };

export function listKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">): ListKey | null {
  // Any modifier means the key is a chord for something else.
  if ([event.metaKey, event.ctrlKey, event.altKey].some(Boolean)) return null;
  switch (event.key) {
    case "j": case "ArrowDown": return { kind: "move", by: 1 };
    case "k": case "ArrowUp": return { kind: "move", by: -1 };
    case "x": return { kind: "task", action: "complete" };
    case "s": return { kind: "task", action: "snooze" };
    case "t": return { kind: "task", action: "tomorrow" };
    case "e": return { kind: "task", action: "edit" };
    case "w": return { kind: "task", action: "cancel" };
    case "Delete": return { kind: "task", action: "requestDelete" };
    case "1": return { kind: "view", view: "today" };
    case "2": return { kind: "view", view: "upcoming" };
    case "3": return { kind: "view", view: "all" };
    case "/": return { kind: "type" };
    case "?": return { kind: "help" };
  }
  return null;
}

/** Keys belong to the text field (or an open menu or dialog) when one has focus. */
export function keysBelongElsewhere(active: Element | null): boolean {
  if (!active) return false;
  return !!active.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='menu'], [role='dialog'], .context-menu");
}

/** Rows that keys move between, in screen order: list rows and timeline blocks and chips. */
export const ROW_SELECTOR = ".list-scroll .task-row .task-text, .list-scroll .tl-block-body, .list-scroll .tl-chip";

export function stepFocus(rows: HTMLElement[], active: Element | null, by: 1 | -1): HTMLElement | null {
  if (!rows.length) return null;
  const index = rows.findIndex((row) => row === active || row.contains(active));
  if (index < 0) return by > 0 ? rows[0]! : rows[rows.length - 1]!;
  return rows[Math.max(0, Math.min(rows.length - 1, index + by))]!;
}

export const KEY_CARD: [string, string, string][] = [
  ["j / ↓", "下一项", "Next task"], ["k / ↑", "上一项", "Previous task"], ["↵", "打开详情", "Open"],
  ["x", "完成", "Complete"], ["s", "稍后提醒 10 分钟", "Snooze 10 min"], ["t", "改期到明天", "Move to tomorrow"],
  ["e", "编辑", "Edit"], ["w", "不做了", "Won't do"], ["Del", "删除…", "Delete…"],
  ["1 2 3", "今天 · 即将到来 · 全部", "Today · Upcoming · All"], ["/", "开始输入", "Type a task"], ["?", "显示这张卡", "Show this card"],
];
