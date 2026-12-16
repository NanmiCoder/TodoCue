import { describe, expect, it } from "vitest";
import { captureChips, withoutChip } from "../src/captureParser.js";

const clock = { now: "2026-09-07T02:00:00.000Z", timezone: "Asia/Shanghai" }; // Monday 10:00
const chips = (text: string, language = "zh-CN") => captureChips(text, clock, language, "2026-09-07");

describe("quick-add chips", () => {
  it("shows what a line will be read as, part by part", () => {
    expect(chips("明天下午3点和设计组评审 !高 #产品 预计45分钟").map((c) => [c.key, c.label])).toEqual([
      ["when", "明天 15:00"], ["remind", "提醒"], ["priority", "紧急"], ["project", "#产品"], ["estimate", "约 45 分钟"],
    ]);
    expect(chips("周五交方案").map((c) => [c.key, c.label])).toEqual([["when", "9月11日周五"]]);
    expect(chips("明天截止交报销").map((c) => [c.key, c.label])).toEqual([["when", "截止 明天"]]);
    expect(chips("Call mom at 6pm", "en").map((c) => c.label)).toEqual(["Today 18:00", "Remind"]);
    expect(chips("普通的一句话")).toEqual([]);
    expect(chips("第一行\n第二行")).toEqual([]);
  });

  it("drops a part by taking its words back out of the input", () => {
    const text = "明天下午3点和设计组评审 !高 #产品";
    const [when, , priority] = chips(text);
    expect(withoutChip(text, priority!)).toBe("明天下午3点和设计组评审 #产品");
    expect(withoutChip(text, when!)).toBe("和设计组评审 !高 #产品");
  });
});
