import type { ToolId } from "./Toolbox.js";
import type { Platform } from "./platform.js";

export type PanelRoute =
  | ToolId
  | "list"
  | "form"
  | "settings"
  | "detail"
  | "calendar"
  | "completed"
  | "periodic"
  | "periodicForm";

type PanelState = {
  route: PanelRoute;
  view: "today" | "upcoming" | "all";
  pinned: boolean;
  busy: boolean;
  hasInput: boolean;
  hasOverlay: boolean;
};

export function panelVisibility(state: PanelState) {
  return {
    autoHide: !state.pinned,
    releasable: !state.pinned && state.route === "list" && state.view === "today" &&
      !state.busy && !state.hasInput && !state.hasOverlay,
  };
}

// React also bubbles pointer events from menus portalled to document.body. Moving
// native focus to the panel during a menu press can tear it down before click.
export function needsPanelFocus(panel: HTMLElement, target: Element) {
  return panel.contains(target) && !panel.ownerDocument.hasFocus() &&
    !!target.closest("input, textarea, button, select, summary, [role=slider], [contenteditable=true]");
}

export function watchMenuBlur(target: EventTarget, hasFocus: () => boolean, dismiss: () => void, platform: Platform) {
  if (platform === "windows") return watchPanelBlur(target, hasFocus, dismiss);
  target.addEventListener("blur", dismiss);
  return () => target.removeEventListener("blur", dismiss);
}

export function watchPanelBlur(target: EventTarget, hasFocus: () => boolean, hide: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  const collapse = () => {
    cancel();
    timer = setTimeout(() => {
      if (!hasFocus()) hide();
    }, 220);
  };
  target.addEventListener("blur", collapse);
  target.addEventListener("focus", cancel);
  return () => {
    cancel();
    target.removeEventListener("blur", collapse);
    target.removeEventListener("focus", cancel);
  };
}
