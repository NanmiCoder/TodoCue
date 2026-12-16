import { describe, expect, it } from "vitest";
import { gaugeValue, litTicks, settled, springStep, TICKS } from "../src/dinggaoLens.js";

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

  it("lights the finished arc from the first tick and leaves it dark with nothing done", () => {
    expect(litTicks(null)).toBe(-1);
    expect(litTicks(0)).toBe(-1);
    expect(litTicks(1 / 8)).toBe(6);
    expect(litTicks(.001)).toBe(0);
    expect(litTicks(1)).toBe(TICKS);
  });

  it("preserves the same motion across different frame rates", () => {
    const simulate = (fps: number) => {
      let marker = { position: 0, velocity: 0 };
      for (let frame = 0; frame < fps / 6; frame++) marker = springStep(marker.position, marker.velocity, 1, 1 / fps);
      return marker;
    };
    const slow = simulate(30);
    const fast = simulate(120);
    expect(slow.position).toBeCloseTo(fast.position, 9);
    expect(slow.velocity).toBeCloseTo(fast.velocity, 9);
  });

  it("rebounds a little, then comes to rest so the frame loop can stop", () => {
    const moving = springStep(0, 0, 1, Math.PI / 10);
    expect(moving.position).toBeGreaterThan(1);
    expect(moving.position).toBeLessThan(1.02);
    expect(settled(moving.position, moving.velocity, 1)).toBe(false);
    let marker = { position: 0, velocity: 0 };
    let frames = 0;
    while (!settled(marker.position, marker.velocity, 1) && frames < 600) {
      marker = springStep(marker.position, marker.velocity, 1, 1 / 60);
      frames++;
    }
    expect(frames).toBeLessThan(90);
  });
});
