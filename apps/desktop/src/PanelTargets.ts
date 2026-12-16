import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { native } from "./bridge.js";

/** Where the host or the tray asks the panel to go. */
export type TargetKind =
  | "capture"
  | "reschedule"
  | "task"
  | "task_edit"
  | "task_delete"
  | "periodic"
  | "open"
  | "new_task"
  | "new_periodic"
  | "periodic_list"
  | "settings";
/** Targets the panel can open without the runtime. */
export const LOCAL_TARGETS: TargetKind[] = ["new_task", "new_periodic", "periodic_list", "settings"];
export interface PanelTarget {
  kind: TargetKind;
  id?: string;
}

/**
 * Listens, once, for every way a target reaches the panel: the page's own `todocue:reveal` and
 * `todocue:route` events, the host's `task:reveal` and `route:reveal`, and the target the host
 * kept for it before the WebView was ready (`route_ready`).
 */
export function usePanelTargets(
  setPendingTarget: (target: PanelTarget) => void,
  setError: (message: string) => void,
) {
  useEffect(() => {
    const reveal = (id: string) => setPendingTarget({ kind: "task", id });
    const handler = (event: Event) =>
      reveal((event as CustomEvent<string>).detail);
    window.addEventListener("todocue:reveal", handler);
    const routeHandler = (event: Event) =>
      setPendingTarget((event as CustomEvent).detail);
    window.addEventListener("todocue:route", routeHandler);
    let dispose: (() => void) | undefined,
      stopped = false;
    const revealRoute = (target: PanelTarget) => setPendingTarget(target);
    if (native)
      void (async () => {
        const stops = await Promise.all([
          listen<string>("task:reveal", (event) => reveal(event.payload)),
          listen<PanelTarget>("route:reveal", (event) => revealRoute(event.payload)),
        ]);
        if (stopped) {
          stops.forEach((stop) => stop());
          return;
        }
        dispose = () => stops.forEach((stop) => stop());
        const target = await invoke<PanelTarget | null>("route_ready");
        if (target && !stopped) revealRoute(target);
      })().catch((error) => setError(String(error)));
    return () => {
      stopped = true;
      dispose?.();
      window.removeEventListener("todocue:reveal", handler);
      window.removeEventListener("todocue:route", routeHandler);
    };
  }, []);
}
