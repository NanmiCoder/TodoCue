import { describe, expect, it } from "vitest";
import { zoneLabel } from "../src/dates.js";

describe("zoneLabel", () => {
  const winter = new Date("2026-12-15T12:00:00Z");

  it("names a foreign zone with its offset instead of the IANA id", () => {
    expect(zoneLabel("America/Los_Angeles", "en", winter, "Asia/Shanghai")).toBe("Pacific Time · GMT-8");
    expect(zoneLabel("America/Los_Angeles", "zh-CN", winter, "Asia/Shanghai")).toBe("北美太平洋时间 · GMT-8");
  });

  it("says nothing when the task is in this computer's zone", () => {
    expect(zoneLabel("Asia/Shanghai", "zh-CN", winter, "Asia/Shanghai")).toBeNull();
  });

  it("falls back to the id for a zone the platform cannot name", () => {
    expect(zoneLabel("Not/AZone", "en", winter, "UTC")).toBe("Not/AZone");
  });
});
