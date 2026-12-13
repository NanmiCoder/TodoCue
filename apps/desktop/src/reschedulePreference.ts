import type { RescheduleMode } from "./dates.js";

const storageKey = "todocue:reschedule-mode";
let lastMode: RescheduleMode = "reminder";

export function readRescheduleMode(): RescheduleMode {
  try {
    const saved = globalThis.localStorage?.getItem(storageKey);
    if (saved === "plan" || saved === "reminder" || saved === "all") return saved;
  } catch {}
  return lastMode;
}

export function rememberRescheduleMode(mode: RescheduleMode) {
  lastMode = mode;
  try {
    globalThis.localStorage?.setItem(storageKey, mode);
  } catch {}
}
