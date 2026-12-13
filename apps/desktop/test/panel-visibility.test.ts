import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panelVisibility, watchPanelBlur, type PanelRoute } from "../src/panelVisibility.js";

const clean = {
  route: "list",
  view: "today",
  pinned: false,
  busy: false,
  hasInput: false,
  hasOverlay: false,
} as const;

const routes: PanelRoute[] = [
  "list", "detail", "form", "calendar", "settings", "completed", "periodic", "periodicForm",
  "tools", "capture", "reminders", "inbox", "focus", "planner", "batch", "checklists",
  "workflow", "outlook", "policy", "protection", "updates",
];

describe("Windows panel visibility", () => {
  it.each(routes)("respects pinning without discarding the active %s page", route => {
    expect(panelVisibility({ ...clean, route })).toEqual({ autoHide: true, releasable: route === "list" });
    expect(panelVisibility({ ...clean, route, pinned: true })).toEqual({ autoHide: false, releasable: false });
  });

  it("hides without releasing drafts, pending actions, overlays or other list views", () => {
    for (const state of [{ busy: true }, { hasInput: true }, { hasOverlay: true },
      { view: "upcoming" }, { view: "all" }] as const) {
      expect(panelVisibility({ ...clean, ...state })).toEqual({ autoHide: true, releasable: false });
    }
  });
});

describe("Windows panel blur", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("collapses once after sustained blur even when the browser repeats the event", () => {
    const target = new EventTarget();
    const hide = vi.fn();
    const stop = watchPanelBlur(target, () => false, hide);
    target.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(100);
    target.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(219);
    expect(hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hide).toHaveBeenCalledTimes(1);
    stop();
  });

  it("cancels on focus, rechecks document focus and disarms on pin or unmount", () => {
    const target = new EventTarget();
    const hide = vi.fn();
    const focused = vi.fn(() => false);
    const stop = watchPanelBlur(target, focused, hide);
    target.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(200);
    target.dispatchEvent(new Event("focus"));
    vi.runAllTimers();
    expect(focused).not.toHaveBeenCalled();
    target.dispatchEvent(new Event("blur"));
    focused.mockReturnValueOnce(true);
    vi.runAllTimers();
    expect(focused).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event("blur"));
    stop();
    target.dispatchEvent(new Event("blur"));
    vi.runAllTimers();
    expect(hide).not.toHaveBeenCalled();
  });
});
