import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cssMotion } from "../src/tokens.js";

const src = join(__dirname, "../src");
const sheets = readdirSync(src).filter((name) => name.endsWith(".css")).map((name) => [name, readFileSync(join(src, name), "utf8")] as const);
const root = /:root\s*{([^}]*)}/.exec(readFileSync(join(src, "style.css"), "utf8"))![1]!;
const declarations = (css: string) => [...css.matchAll(/(?:^|[;{\s])([a-z-]+)\s*:\s*([^;{}]+)/g)].map((m) => [m[1]!, m[2]!.trim()] as const);

describe("design tokens", () => {
  it("declares the CSS motion values tokens.ts names, with the same values", () => {
    for (const [name, value] of Object.entries(cssMotion)) expect(root).toContain(`${name}: ${value};`);
  });

  it("keeps every fixed font size on the shared scale and none below 11px", () => {
    const allowed = new Set([11, 12, 13, 14, 15, 17, 22]);
    for (const [sheet, css] of sheets) {
      for (const [prop, value] of declarations(css)) {
        if (prop !== "font-size") continue;
        const px = /^(\d+(?:\.\d+)?)px/.exec(value);
        if (!px) continue;
        const size = Number(px[1]);
        expect(size >= 24 || allowed.has(size), `${sheet}: font-size ${value}`).toBe(true);
      }
    }
  });

  it("eases colour, background and opacity without overshoot", () => {
    for (const [sheet, css] of sheets) {
      for (const [prop, value] of declarations(css)) {
        if (prop !== "transition") continue;
        for (const part of value.split(",")) {
          const property = part.trim().split(/\s+/)[0]!;
          if (!/^(color|background|background-color|border-color|opacity|box-shadow)$/.test(property)) continue;
          expect(part, `${sheet}: ${value}`).not.toMatch(/--(ease-snap|ease-pop|dg-spring)/);
        }
      }
    }
  });
});
