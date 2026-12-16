import { describe, expect, it } from "vitest";
import { keysBelongElsewhere, listKey, stepFocus } from "../src/listKeys.js";

const key = (key: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey", boolean>> = {}) =>
  listKey({ key, metaKey: false, ctrlKey: false, altKey: false, ...mods });

describe("list keys", () => {
  it("maps single keys to moves, task actions and views, and leaves modified keys alone", () => {
    expect(key("j")).toEqual({ kind: "move", by: 1 });
    expect(key("ArrowUp")).toEqual({ kind: "move", by: -1 });
    expect(key("x")).toEqual({ kind: "task", action: "complete" });
    expect(key("w")).toEqual({ kind: "task", action: "cancel" });
    expect(key("2")).toEqual({ kind: "view", view: "upcoming" });
    expect(key("?")).toEqual({ kind: "help" });
    expect(key("x", { ctrlKey: true })).toBeNull();
    expect(key("q")).toBeNull();
  });

  it("steps through rows and starts at an end when nothing is focused", () => {
    const rows = [{ contains: () => false }, { contains: () => false }, { contains: () => false }] as unknown as HTMLElement[];
    expect(stepFocus(rows, null, 1)).toBe(rows[0]);
    expect(stepFocus(rows, null, -1)).toBe(rows[2]);
    expect(stepFocus(rows, rows[1]!, 1)).toBe(rows[2]);
    expect(stepFocus(rows, rows[2]!, 1)).toBe(rows[2]);
    expect(stepFocus([], null, 1)).toBeNull();
  });

  it("gives keys to text fields and menus", () => {
    const inside = (selector: string) => ({ closest: (s: string) => (s.split(",").some((part) => part.trim() === selector) ? {} : null) }) as unknown as Element;
    expect(keysBelongElsewhere(inside("input"))).toBe(true);
    expect(keysBelongElsewhere(inside(".context-menu"))).toBe(true);
    expect(keysBelongElsewhere(inside("button"))).toBe(false);
    expect(keysBelongElsewhere(null)).toBe(false);
  });
});
