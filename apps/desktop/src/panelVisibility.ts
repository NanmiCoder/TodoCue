import type { ToolId } from "./Toolbox.js";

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
