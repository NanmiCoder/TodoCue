import { describe, expect, it } from "vitest";
import { applyTextScale, readTextScale } from "../src/textScale.js";

describe("text size", () => {
  it("reads only the three offered sizes and writes the CSS variable", () => {
    expect(readTextScale({ getItem: () => "1.3" })).toBe(1.3);
    expect(readTextScale({ getItem: () => "2" })).toBe(1);
    expect(readTextScale({ getItem: () => null })).toBe(1);
    const set: Record<string, string> = {};
    const saved: Record<string, string> = {};
    applyTextScale(1.15, { style: { setProperty: (k: string, v: string) => { set[k] = v; } } } as unknown as HTMLElement, { setItem: (k, v) => { saved[k] = v; } });
    expect(set).toEqual({ "--text-scale": "1.15" });
    expect(saved).toEqual({ "todocue.textScale": "1.15" });
  });
});
