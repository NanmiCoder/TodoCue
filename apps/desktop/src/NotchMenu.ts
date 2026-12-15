import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { Task } from "@todocue/shared";
import { native } from "./bridge.js";
import type { ContextMenuApi, MenuAnchor } from "./ContextMenu.js";
import type { MenuItem } from "./menuModel.js";
import {
  estimateMenuHeight,
  menuAbandoned,
  menuWindowHeight,
  pinDuringMenu,
  pointerIsOutside,
  QUICK_LOOK_MAX_HEIGHT,
  recallPin,
  restorePinAfterMenu,
  shouldCollapseQuickLook,
  type PinMemory,
  type PointerSample,
  type QuickLookClose,
} from "./model.js";
import { dial } from "./tokens.js";

/** The window must hold an open (or opening) menu. */
export interface MenuFloor {
  anchorY: number;
  height: number;
}
/** Pin state before the menu opened, restored when it closes. */
export interface MenuPin {
  before: boolean;
  opened: boolean;
}

/** Everything the notch's row menu reads and writes; refs are read when the menu acts, never captured. */
export interface NotchMenuEnv {
  contextMenu: ContextMenuApi;
  /** Null when there is no menu. */
  floor: RefObject<MenuFloor | null>;
  /** Null while no menu is active. */
  pin: RefObject<MenuPin | null>;
  /** Pin state at the moment of a secondary press, before focusing the row could pin the quick look. */
  pinBeforePress: RefObject<PinMemory | null>;
  interaction: RefObject<{ expanded: boolean; pinned: boolean }>;
  leaveTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  presentNow: RefObject<() => Promise<unknown>>;
  setPinned: (pinned: boolean) => void;
  setFocusTick: Dispatch<SetStateAction<number>>;
  pointerPos: RefObject<{ x: number; y: number } | null>;
  hostPointer: RefObject<PointerSample | null>;
  domPointer: RefObject<PointerSample | null>;
  hovering: RefObject<boolean>;
  markDom: (inside: boolean) => void;
  pointer: RefObject<{ enter: () => void; leave: () => void }>;
  closeQuickLook: (reason?: QuickLookClose) => void;
  quickInput: RefObject<HTMLInputElement | null>;
  expanded: boolean;
  online: boolean;
}

/**
 * The quick look's row menu. Growing the notch window resizes the WebView, which would dismiss a
 * menu that was already open, so a menu waits for the new size before it opens; the quick look is
 * pinned for as long as the menu is up and gets its earlier pin back afterwards.
 */
export function useNotchMenu(env: NotchMenuEnv) {
  const { contextMenu, floor: menuFloor, pin: menuPin, interaction, leaveTimer, expanded, online } = env;
  /**
   * Open the menu once the window can hold it: growing the window resizes the WebView, which
   * would dismiss a menu that was already open, so the menu waits for the new size. The quick look
   * is pinned for as long as the menu is up.
   */
  async function openTaskMenu(task: Task, anchor: MenuAnchor, items: MenuItem[]) {
    const floor = { anchorY: anchor.y, height: estimateMenuHeight(items) };
    // Only a fresh memory of a secondary press counts; a menu opened by keyboard or touch has none.
    const remembered = recallPin(env.pinBeforePress.current, Date.now());
    if (!menuPin.current) menuPin.current = { before: remembered ?? interaction.current.pinned, opened: false };
    env.pinBeforePress.current = null;
    clearTimeout(leaveTimer.current);
    interaction.current.pinned = pinDuringMenu(menuPin.current.before, true);
    env.setPinned(true);
    menuFloor.current = floor;
    await env.presentNow.current();
    const wanted = menuWindowHeight({ content: 0, cap: QUICK_LOOK_MAX_HEIGHT, menu: floor });
    // The native window has resized; wait until the page reports it before placing the menu.
    for (let waited = 0; native && window.innerHeight < wanted - 1 && waited < 600; waited += 16)
      await new Promise((resolve) => setTimeout(resolve, 16));
    if (native) await new Promise((resolve) => setTimeout(resolve, 50));
    if (!menuPin.current) return;
    menuPin.current.opened = true;
    contextMenu.open(anchor, items, task.title);
  }
  // Closing the menu gives the window back its height and the quick look its earlier pin state.
  useEffect(() => {
    const session = menuPin.current;
    if (contextMenu.isOpen || !session?.opened) return;
    menuPin.current = null;
    menuFloor.current = null;
    // The quick look may have closed while the menu was up (outside click, the panel opened): then
    // there is nothing left to pin.
    const stillOpen = interaction.current.expanded;
    const restored = restorePinAfterMenu({ before: pinDuringMenu(session.before, false), expanded: stillOpen });
    interaction.current.pinned = restored;
    env.setPinned(restored);
    env.setFocusTick((value) => value + 1);
    if (!stillOpen) return;
    // The pointer may have left while the menu was up, and the page never saw it leave. In the
    // native window the page's box is the whole window, so geometry says nothing there: the host's
    // `notch:pointer` and the page's enter/leave decide. The browser preview still asks geometry.
    const box = document.querySelector(".notch")?.getBoundingClientRect();
    const at = env.pointerPos.current;
    const geometryAway = !!box && !!at && (at.x < box.left || at.x >= box.right || at.y < box.top || at.y >= box.bottom);
    const away = pointerIsOutside({ native, geometryAway, host: env.hostPointer.current, dom: env.domPointer.current });
    if (!restored && away) {
      if (env.hovering.current) {
        env.markDom(false);
        env.pointer.current.leave();
      } else {
        // Already counted as gone while the menu held the pin; start the timer that pin cancelled.
        clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => {
          if (shouldCollapseQuickLook("leave", { ...interaction.current, editing: document.activeElement === env.quickInput.current })) env.closeQuickLook("leave");
        }, dial.leaveDelay);
      }
    }
  }, [contextMenu.isOpen]);
  // Windows has no global click monitor, so a click on the desktop never reaches the page and an
  // abandoned menu would hold the quick look open for good. While a menu is up, the host's report
  // of the pointer being outside the window for MENU_ABSENCE_MS closes it (the usual restore and
  // leave timer then follow). Harmless on macOS. Not verified on real Windows hardware.
  useEffect(() => {
    if (!contextMenu.isOpen || !native) return;
    const close = contextMenu.close;
    const timer = setInterval(() => {
      if (menuAbandoned({ host: env.hostPointer.current, dom: env.domPointer.current, now: Date.now() })) close();
    }, 200);
    return () => clearInterval(timer);
  }, [contextMenu.isOpen]);
  // A menu belongs to the quick look and to one connection state.
  useEffect(() => {
    if (!expanded || !online) {
      contextMenu.close();
      if (menuPin.current && !menuPin.current.opened) { menuPin.current = null; menuFloor.current = null; }
    }
  }, [expanded, online]);
  return { openTaskMenu };
}
