import { describe, expect, it } from "vitest";
import { capturePayload, captureProblem, isSmartCapture, parseCapture } from "../src/captureParser.js";

const clock = { now: "2026-12-12T04:55:16.000Z", timezone: "America/New_York" };

describe("local smart capture", () => {
  it.each([
    ["明天下午3点提醒我开会", "开会"],
    ["明天下午三点提醒我开会", "开会"],
    ["Remind me to meet tomorrow at 3 pm", "meet"],
    ["Remind me tomorrow at 15:00 to meet", "meet"],
  ])("reads a local reminder: %s", (text, title) => {
    const draft = parseCapture(text, clock);
    expect(isSmartCapture(text)).toBe(true);
    expect(captureProblem(draft, "en")).toBeNull();
    expect(capturePayload(draft)).toMatchObject({ title, scheduledDate: null, timezone: clock.timezone,
      scheduledAt: "2026-12-12T20:00:00.000Z", reminderAt: "2026-12-12T20:00:00.000Z" });
  });

  it.each(["20分钟后检查部署结果", "Check deployment results in 20 minutes", "In 20 min check deployment results"])(
    "adds elapsed minutes across midnight: %s", (text) => {
      const draft = parseCapture(text, clock);
      expect(isSmartCapture(text)).toBe(true);
      expect(draft).toMatchObject({ date: "2026-12-12", time: "00:15:16", estimate: "" });
      expect(draft.title.toLowerCase()).toMatch(/^(?:检查部署结果|check deployment results)$/);
      expect(capturePayload(draft)).toMatchObject({ scheduledAt: "2026-12-12T05:15:16.000Z", reminderAt: "2026-12-12T05:15:16.000Z" });
    },
  );

  it.each([["每周五下午5点写周报", "写周报"], ["Write report every Friday at 5pm", "Write report"]])(
    "sends local recurring times, skipping today's passed slot: %s", (text, title) => {
      expect(isSmartCapture(text)).toBe(true);
      const draft = parseCapture(text, clock);
      expect(capturePayload(draft)).toMatchObject({ title, startDate: "2026-12-18", timezone: clock.timezone,
        repeat: { kind: "weekly", weekdays: [5] }, scheduledTime: "17:00", reminderTime: "17:00" });
      const edited = capturePayload({ ...draft, date: "2026-12-20", time: "09:30", remind: false });
      expect(edited.repeat).toEqual({ kind: "weekly", weekdays: [7] });
      expect(edited.scheduledTime).toBe("09:30");
      expect(edited.reminderTime).toBeUndefined();
    },
  );

  it.each([["今天下班前提交方案 #工作", "提交方案", "工作"], ["Submit proposal by EOD today #Work", "Submit proposal", "Work"]])(
    "uses a deadline, not a scheduled time: %s", (text, title, project) => {
      const payload = capturePayload(parseCapture(text, clock));
      expect(isSmartCapture(text)).toBe(true);
      expect(payload).toMatchObject({ title, project, dueAt: "2026-12-11T23:00:00.000Z", reminderAt: null });
      expect(payload.scheduledAt).toBeUndefined();
    },
  );

  it.each([["修复登录问题 !高 预计30分钟", "修复登录问题"], ["Fix login !high est. 0.5 hours", "Fix login"]])(
    "keeps estimates separate from relative reminders: %s", (text, title) => {
      expect(isSmartCapture(text)).toBe(true);
      expect(capturePayload(parseCapture(text, clock))).toMatchObject({ title, priority: "high", estimateMinutes: 30,
        scheduledDate: "2026-12-11", scheduledAt: null, reminderAt: null });
    },
  );

  it("extracts links before interpreting time or project syntax in URLs", () => {
    const link = "https://example.org/tomorrow?q=12:00#work";
    expect(parseCapture(`Read ${link} and https://example.net/docs. #研讨`, clock)).toMatchObject({
      title: "Read and", notes: `${link}\nhttps://example.net/docs`, project: "研讨", date: "2026-12-11", time: "",
    });
    expect(parseCapture(link, clock)).toMatchObject({ title: "example.org", notes: link, project: "" });
    expect(isSmartCapture(link)).toBe(true);
  });

  it("does not route ordinary text or numeric issue references through preview", () => {
    for (const text of ["", "学习 C#", "Fix issue #123", "Update today'sMenu", "unestimated", "修复登录问题", "有一点问题", "Deploy!"])
      expect(isSmartCapture(text), text).toBe(false);
    expect(isSmartCapture("One\r\nTwo")).toBe(true);
  });

  it("distinguishes date-only deadlines from plans and keeps localized clocks intact", () => {
    expect(capturePayload(parseCapture("By tomorrow submit proposal", clock))).toMatchObject({ title: "submit proposal", dueDate: "2026-12-12" });
    expect(capturePayload(parseCapture("Meet on 2026-12-18", clock))).toMatchObject({ title: "Meet", scheduledDate: "2026-12-18" });
    expect(parseCapture("明天下午一点开会", clock)).toMatchObject({ title: "开会", time: "13:00" });
    expect(captureProblem(parseCapture(`${"9".repeat(320)}分钟后开会`, clock), "en")).toMatch(/valid time/);
  });

  it("separates calendar days from elapsed hours and preserves an ambiguous fall-back instant", () => {
    const spring = { ...clock, now: "2026-03-07T23:30:00.000Z" };
    expect(capturePayload(parseCapture("明天下午3点提醒我开会", spring)).reminderAt).toBe("2026-03-08T19:00:00.000Z");
    expect(captureProblem(parseCapture("明天凌晨2点半开会", spring), "en")).toMatch(/valid time/);
    const fall = { ...clock, now: "2026-11-01T05:55:16.789Z" };
    const draft = parseCapture("20分钟后确认", fall);
    expect(draft.time).toBe("01:15:16");
    expect(capturePayload(draft).reminderAt).toBe("2026-11-01T06:15:16.789Z");
    expect(capturePayload({ ...draft, time: "02:00" }).reminderAt).toBe("2026-11-01T07:00:00.000Z");
  });

  it("uses the runtime zone even when it is on the opposite calendar day", () => {
    const shanghai = { ...clock, timezone: "Asia/Shanghai" };
    expect(capturePayload(parseCapture("明天下午3点提醒我开会", shanghai)).reminderAt).toBe("2026-12-13T07:00:00.000Z");
    expect(captureProblem(parseCapture("明天25点开会", clock), "zh-CN")).toMatch(/有效/);
    expect(captureProblem(parseCapture("Reminder 2026-02-30", clock), "en")).toMatch(/date/);
    expect(captureProblem(parseCapture("明天提醒我开会", clock), "zh-CN")).toMatch(/提醒时间/);
    expect(captureProblem(parseCapture("明天 #工作", clock), "zh-CN")).toMatch(/标题/);
  });
});
