import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

// bridge.ts ↔ the Rust host is a hand-kept contract. The host's commands are registered in one
// place (commands.rs); the names the WebViews invoke must be exactly those, and each must be a
// `#[tauri::command]` function somewhere in src-tauri/src.
const web = new URL("../src/", import.meta.url);
const host = new URL("../src-tauri/src/", import.meta.url);

function files(dir: URL, pattern: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) return files(new URL(`${name}/`, dir), pattern);
    return pattern.test(name) ? [readFileSync(url, "utf8")] : [];
  });
}

const invoked = new Set(
  files(web, /\.tsx?$/).flatMap((source) =>
    [...source.matchAll(/\binvoke(?:<[^(]*?>)?\(\s*"([a-z_]+)"/g)].map((match) => match[1]!),
  ),
);

const handler = readFileSync(new URL("commands.rs", host), "utf8").match(/generate_handler!\[([\s\S]*?)\]/);
const registered = (handler?.[1] ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((path) => path.split("::").at(-1)!);

const hostSource = files(host, /\.rs$/).join("\n");

describe("tauri commands", () => {
  it("are registered once each", () => {
    expect(registered.length).toBeGreaterThan(0);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it("are exactly the ones the WebViews invoke", () => {
    expect([...registered].sort()).toEqual([...invoked].sort());
  });

  it.each(registered)("%s is a #[tauri::command] function", (name) => {
    expect(hostSource).toMatch(new RegExp(`#\\[tauri::command\\]\\s*pub(?:\\(crate\\))? (?:async )?fn ${name}\\(`));
  });
});
