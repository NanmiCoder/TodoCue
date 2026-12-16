import { useEffect, useRef, type RefObject } from "react";
import { hidePanel, quitApp } from "./bridge.js";
import { isCompositionKey } from "./quickAdd.js";
import { createShortcutHandler, type ShortcutIntent, type ShortcutState } from "./shortcuts.js";
import type { ToastState, UndoAction } from "./toast.js";
import type { PanelRoute as Route } from "./panelVisibility.js";

/** What a shortcut can do to the panel. Read at the moment the key is pressed, never captured. */
export interface PanelShortcutActions {
  route: Route;
  navigate(route: Route): void;
  closeMenu(): void;
  closeDelete(): void;
  cancelMove(): void;
  back(): void;
  clearSearch(): void;
  undo(action: UndoAction): void;
  newTask(): void;
  focusQuickAdd(): void;
  refresh(): void;
}

/**
 * Window-level shortcuts. The listener is installed once and reads the panel's state when a key
 * is pressed, so what it acts on is never the render it was installed in (a toast raised inside
 * `run()` used to be undone against that render's `saving`, which was still true).
 */
export function usePanelShortcuts(
  state: Omit<ShortcutState, "toast">,
  toastState: RefObject<ToastState>,
  actions: PanelShortcutActions,
) {
  const shortcutState = useRef(state);
  shortcutState.current = state;
  const performShortcut = useRef<(intent: ShortcutIntent) => void>(() => {});
  performShortcut.current = (intent) => perform(intent, actions);
  useEffect(() => {
    const handle = createShortcutHandler(
      () => ({ ...shortcutState.current, toast: toastState.current }),
      (intent) => performShortcut.current(intent),
    );
    const handler = (event: KeyboardEvent) => {
      if (isCompositionKey(event) || document.querySelector("dialog[open]")) return;
      handle(event);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
  // Native `<details>` menus stay open until toggled again; close them on an outside press or a choice.
  useEffect(() => {
    const close = (event: Event) => {
      const target = event.target as Element | null;
      for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.action-menu[open]")) {
        if (!menu.contains(target)) menu.open = false;
        else if (event.type === "click" && target?.closest(".action-menu > div button")) menu.open = false;
      }
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("click", close, true);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("click", close, true);
    };
  }, []);
}

function perform(intent: ShortcutIntent, actions: PanelShortcutActions) {
  switch (intent.kind) {
    case "tools": actions.navigate("tools"); break;
    case "closeMenu": actions.closeMenu(); break;
    case "cancelDelete": actions.closeDelete(); break;
    case "cancelMove": actions.cancelMove(); break;
    case "back": actions.back(); break;
    case "clearSearch": actions.clearSearch(); break;
    case "hide": void hidePanel(); break;
    case "toggleCalendar": actions.navigate(actions.route === "calendar" ? "list" : "calendar"); break;
    case "undo": actions.undo(intent.action); break;
    case "newTask": actions.newTask(); break;
    case "focusSearch": actions.focusQuickAdd(); break;
    case "refresh": actions.refresh(); break;
    case "settings": actions.navigate("settings"); break;
    case "quit": void quitApp(); break;
  }
}
