import { describe, expect, it } from "vitest";
import { dampPointer, gaugeValue, springStep } from "../src/dinggaoLens.js";

describe("Dinggao instruments", () => {
  it("uses a padded count when there is no day progress", () => {
    expect(gaugeValue(0, 0, 0)).toEqual({ fraction: null, readout: "00" });
    expect(gaugeValue(7, 0, 0).readout).toBe("07");
    expect(gaugeValue(124, 0, 0).readout).toBe("124");
  });

  it("does not round up unfinished work or lose whole percentages", () => {
    expect(gaugeValue(71, 29, 100)).toEqual({ fraction: .29, readout: "29%" });
    expect(gaugeValue(1, 299, 300).readout).toBe("99%");
    expect(gaugeValue(0, 1, 1)).toEqual({ fraction: 1, readout: "100%" });
  });

  it("preserves the same motion across different frame rates", () => {
    const simulate = (fps: number) => {
      let pointer = -1;
      let marker = { position: 0, velocity: 0 };
      for (let frame = 0; frame < fps / 6; frame++) {
        pointer = dampPointer(pointer, 1, 1 / fps);
        marker = springStep(marker.position, marker.velocity, 1, 1 / fps);
      }
      return { pointer, ...marker };
    };
    const slow = simulate(30);
    const fast = simulate(120);
    expect(slow.pointer).toBeCloseTo(fast.pointer, 9);
    expect(slow.position).toBeCloseTo(fast.position, 9);
    expect(slow.velocity).toBeCloseTo(fast.velocity, 9);
    expect(slow.pointer).toBeLessThan(1);
  });

  it("gives a small rebound then settles on release", () => {
    const pressed = springStep(0, 0, 1, Math.PI / 10);
    expect(pressed.position).toBeGreaterThan(1);
    expect(pressed.position).toBeLessThan(1.02);
    const released = springStep(pressed.position, pressed.velocity, 0, 1);
    expect(released.position).toBeCloseTo(0, 4);
    expect(released.velocity).toBeCloseTo(0, 4);
  });
});
