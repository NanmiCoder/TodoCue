import { describe, expect, it } from "vitest";
import { MeetingProbe, deviceInUse, reminderPolicyState } from "../src/index.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const key = (app: string, start: string, stop: string) =>
  `HKEY_CURRENT_USER\\...\\ConsentStore\\webcam\\${app}\r\n    Value    REG_SZ    Allow\r\n    LastUsedTimeStart    REG_QWORD    0x${start}\r\n    LastUsedTimeStop    REG_QWORD    0x${stop}\r\n`;

describe("meeting hint", () => {
  it("sees a device in use only when an app started it and has not stopped", () => {
    expect(deviceInUse(key("Teams", "1d9a0b2c3d4e5f6", "0"))).toBe(true);
    expect(deviceInUse(key("Teams", "1d9a0b2c3d4e5f6", "1d9a0b2c3d4e600"))).toBe(false);
    expect(deviceInUse(key("Never", "0", "0"))).toBe(false);
    expect(deviceInUse(key("Old", "1", "2") + key("Zoom", "5", "0"))).toBe(true);
    expect(deviceInUse("")).toBe(false);
  });

  it("answers from a cache that refreshes in the background, and never on other platforms", async () => {
    let calls = 0;
    const probe = new MeetingProbe({ platform: "win32", ttlMs: 1000, query: async () => { calls++; return key("Teams", "5", "0"); } });
    expect(probe.inMeeting(0)).toBe(false); // first answer comes from the empty cache
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(probe.inMeeting(10)).toBe(true);
    expect(calls).toBe(2); // webcam + microphone, once
    expect(new MeetingProbe({ platform: "darwin", query: async () => key("x", "5", "0") }).inMeeting()).toBe(false);
  });

  it("holds reminders for a minute at a time while in a meeting, unless turned off", () => {
    const home = mkdtempSync(join(tmpdir(), "todocue-meeting-"));
    const now = new Date("2026-09-07T02:00:00.000Z");
    expect(reminderPolicyState(home, now, true)).toMatchObject({ busy: true, meetingUntil: "2026-09-07T02:01:00.000Z" });
    expect(reminderPolicyState(home, now, false)).toMatchObject({ busy: false, meetingUntil: null });
    writeFileSync(join(home, "reminder-policy.json"), JSON.stringify({ privacy: false, until: null, workdays: null, timezone: "UTC", skippedUntil: null, meetingQuiet: false }));
    expect(reminderPolicyState(home, now, true)).toMatchObject({ busy: false, meetingUntil: null });
  });
});
