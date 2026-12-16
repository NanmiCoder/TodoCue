import { describe, expect, it } from "vitest";
import type { Board } from "@todocue/client";
import { welcomeDue } from "../src/Welcome.js";

const board = (open: number, done = 0) => ({ all: Array.from({ length: open }, (_, i) => ({ id: `t${i}` })), today: { completed: Array.from({ length: done }) } }) as unknown as Board;
const store = (value: string | null) => ({ getItem: () => value });

describe("first-run guide", () => {
  it("shows only on an empty first run, keeps going once started, and never after it is done", () => {
    expect(welcomeDue(board(0), store(null))).toBe(true);
    expect(welcomeDue(board(3), store(null))).toBe(false);
    expect(welcomeDue(board(0, 2), store(null))).toBe(false);
    expect(welcomeDue(board(1), store("2"))).toBe(true);
    expect(welcomeDue(board(0), store("done"))).toBe(false);
    expect(welcomeDue(null, store(null))).toBe(false);
  });
});
