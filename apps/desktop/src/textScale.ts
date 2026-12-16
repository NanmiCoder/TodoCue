/** Text size: the panel and notch read it at start-up; the panel menu changes it. */
export const TEXT_SCALES = [1, 1.15, 1.3] as const;
export type TextScale = (typeof TEXT_SCALES)[number];
const KEY = "todocue.textScale";

export function readTextScale(storage: Pick<Storage, "getItem"> = localStorage): TextScale {
  const value = Number(storage.getItem(KEY));
  return (TEXT_SCALES as readonly number[]).includes(value) ? (value as TextScale) : 1;
}

export function applyTextScale(scale: TextScale, root: HTMLElement = document.documentElement, storage?: Pick<Storage, "setItem">) {
  root.style.setProperty("--text-scale", String(scale));
  storage?.setItem(KEY, String(scale));
}
