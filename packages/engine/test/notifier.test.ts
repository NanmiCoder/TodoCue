import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HelperNotifier, type HelperNotifierOptions } from "../src/notifier.js";

const tempDirs: string[] = [];
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
  vi.stubEnv("TODOCUE_NOTIFIER", undefined);
  vi.stubEnv("TODOCUE_HOME", undefined);
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Stand-in for TodoCueNotifier.app: prints one JSON line and exits with `code`, which is
 * exactly the contract the real helper keeps (see apps/macos/README.md).
 */
function fakeHelper(payload: unknown, code = 0): HelperNotifierOptions {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-notifier-"));
  tempDirs.push(dir);
  const script = path.join(dir, "notifier.cjs");
  fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(payload) + "\n")}); process.exit(${code});`);
  return { helperPath: process.execPath, helperArgs: [script] };
}

function recordingHelper(platform: "win32" | "darwin") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-notifier-origin-"));
  tempDirs.push(dir);
  const script = path.join(dir, "notifier.cjs"), record = path.join(dir, "args.json");
  const ticketRecord = path.join(dir, "tickets.json");
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));
    const tickets = process.env.TODOCUE_TOAST_TICKETS;
    fs.writeFileSync(${JSON.stringify(ticketRecord)}, tickets || 'null');
    console.log(JSON.stringify({ok:true,authorization:'authorized',actions:!!tickets,channel:tickets?'windows-toast':undefined}));`);
  const home = path.join(dir, "custom data");
  fs.mkdirSync(home);
  Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
  const options = { helperPath: process.execPath, helperArgs: [script], allowOsascriptFallback: false };
  return {
    home, options, notifier: new HelperNotifier({ ...options, home }),
    settings: path.join(home, "desktop-preview-settings.json"),
    args: () => JSON.parse(fs.readFileSync(record, "utf8")) as string[],
    tickets: () => JSON.parse(fs.readFileSync(ticketRecord, "utf8")),
  };
}

const testTickets = { complete: "a".repeat(64), snooze10: "b".repeat(64), snooze60: "c".repeat(64) };
const taskPayload = { id: "t_1", title: "Reminder", taskId: "t_1", reminderId: "r_1", taskVersion: 4 };

describe("HelperNotifier", () => {
  it("only supplies newly issued tickets to the matching Windows delivery, never argv or status", async () => {
    const { notifier, home, tickets, args } = recordingHelper("win32");
    const revoke = vi.fn();
    const issue = vi.fn(() => ({ tickets: testTickets, revoke }));
    vi.stubEnv("TODOCUE_TOAST_TICKETS", "inherited");
    notifier.bindToastActions(path.dirname(home), issue);
    await notifier.deliver(taskPayload);
    expect(tickets()).toBeNull();
    notifier.bindToastActions(home, issue);
    await notifier.deliver({ id: "summary", title: "Several tasks" });
    expect(tickets()).toBeNull();
    expect(issue).not.toHaveBeenCalled();
    await expect(notifier.deliver(taskPayload)).resolves.toBe("windows-toast");
    expect(issue).toHaveBeenCalledWith(taskPayload);
    expect(tickets()).toEqual(testTickets);
    for (const ticket of Object.values(testTickets)) expect(args().join(" ")).not.toContain(ticket);
    expect(revoke).not.toHaveBeenCalled();
    await notifier.status();
    expect(tickets()).toBeNull();
    expect(process.env.TODOCUE_TOAST_TICKETS).toBe("inherited");
  });

  it("never issues Windows action tickets on macOS", async () => {
    const { notifier, home, tickets } = recordingHelper("darwin");
    const issue = vi.fn();
    notifier.bindToastActions(home, issue);
    await notifier.deliver(taskPayload);
    expect(issue).not.toHaveBeenCalled();
    expect(tickets()).toBeNull();
  });

  it("revokes failed, downgraded and old-helper grants and redacts failed commands", async () => {
    const { home } = recordingHelper("win32");
    const revoke = vi.fn();
    for (const response of [{ ok: true }, { ok: true, actions: false }, { ok: false, error: testTickets.complete }]) {
      const notifier = new HelperNotifier({ ...fakeHelper(response, response.ok ? 0 : 1), home });
      notifier.bindToastActions(home, () => ({ tickets: testTickets, revoke }));
      if (response.ok) await expect(notifier.deliver(taskPayload)).resolves.toBe("helper");
      else await expect(notifier.deliver(taskPayload)).rejects.toThrow("[redacted]");
    }
    expect(revoke).toHaveBeenCalledTimes(3);
  });

  it("continues read-only delivery on grant failure", async () => {
    const { notifier, home, tickets } = recordingHelper("win32");
    notifier.bindToastActions(home, () => { throw new Error("unavailable"); });
    await expect(notifier.deliver(taskPayload)).resolves.toBe("helper");
    expect(tickets()).toBeNull();
  });

  it("does not return a ticket echoed as a delivery channel or retain that grant", async () => {
    const { home } = recordingHelper("win32");
    const revoke = vi.fn();
    const notifier = new HelperNotifier({ ...fakeHelper({ ok: true, actions: true, channel: testTickets.complete }), home });
    notifier.bindToastActions(home, () => ({ tickets: testTickets, revoke }));
    await expect(notifier.deliver(taskPayload)).resolves.toBe("helper");
    expect(revoke).toHaveBeenCalledOnce();
  });

  it("passes the CLI origin and both supplied variants for Windows UI language fallback", async () => {
    const { notifier, args, home, settings } = recordingHelper("win32");
    const payload = { id: "r_123", taskId: "t_123", title: "Reminder", subtitle: "提醒", english: { subtitle: "Reminder" } };
    for (const contents of [undefined, "{", '{"language":"unsupported"}']) {
      if (contents !== undefined) fs.writeFileSync(settings, contents);
      await notifier.deliver(payload);
      expect(args()).toEqual(["deliver", "--id", "r_123", "--title", "Reminder", "--subtitle", "提醒", "--subtitle-en", "Reminder", "--task-id", "t_123", "--sound", "--home", home]);
    }
  });
  it("uses explicit Windows language first, then live settings in the originating directory only", async () => {
    const { notifier, options, args, settings, home } = recordingHelper("win32");
    const envHome = path.dirname(home);
    vi.stubEnv("TODOCUE_HOME", envHome);
    fs.writeFileSync(path.join(envHome, "desktop-preview-settings.json"), '{"language":"zh-CN"}');
    fs.writeFileSync(settings, '{"language":"en"}');
    const payload = { id: "n_1", title: "用户标题", body: "喝水", english: { body: "Drink water" }, periodicId: "p_1", sound: false };
    await notifier.deliver(payload);
    expect(args()).toEqual(["deliver", "--id", "n_1", "--title", "用户标题", "--body", "Drink water", "--periodic-id", "p_1", "--language", "en", "--home", home]);
    await notifier.deliver({ ...payload, language: "zh-CN" });
    expect(args()).toContain("喝水");
    expect(args()).not.toContain("Drink water");
    await new HelperNotifier(options).deliver(payload);
    expect(args().slice(-2)).toEqual(["--language", "zh-CN"]);
    fs.writeFileSync(settings, '{"language":"zh-CN"}');
    await notifier.deliver(payload);
    expect(args()).toContain("喝水");
    await notifier.deliver({ ...payload, language: "en-US", english: { title: "Summary" } });
    expect(args()).toContain("Summary");
    expect(args()).toContain("喝水");
    expect(args().slice(-4)).toEqual(["--language", "en-US", "--home", home]);
  });
  it("passes the originating data directory to deliver on macOS too, so a click can find the right runtime", async () => {
    const { notifier, args, home } = recordingHelper("darwin");
    await notifier.deliver({ id: "r_1", title: "提醒", language: "en", english: { title: "Reminder" } });
    expect(args()).toEqual(["deliver", "--id", "r_1", "--title", "提醒", "--sound", "--home", home]);
    await notifier.status();
    expect(args()).toEqual(["status"]);
  });

  it("reports whether a notification would actually be visible", async () => {
    const hidden = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "authorized", alertStyle: "none", visible: false }) });
    await expect(hidden.status()).resolves.toMatchObject({ authorization: "authorized", alertStyle: "none", visible: false });
    const windows = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "authorized", registered: false, visible: false }) });
    await expect(windows.status()).resolves.toMatchObject({ registered: false, visible: false });
    // An older helper that does not know the field leaves it undefined rather than guessing.
    const older = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "authorized", alertStyle: "banner" }) });
    const status = await older.status();
    expect(status.visible).toBeUndefined();
    expect(status.detail).toBe("alert style: banner");
  });

  it("preserves a Windows blocker on status and request without promising a settings fix", async () => {
    const refusal = { authorization: "denied", detail: "DisabledByGroupPolicy", visible: false, registered: true };
    const notifier = new HelperNotifier(fakeHelper({ ok: false, ...refusal, needsSystemSettings: false }));
    await expect(notifier.status()).resolves.toMatchObject(refusal);
    await expect(notifier.requestAuthorization()).resolves.toMatchObject({ ...refusal, needsSystemSettings: false });
  });

  it("marks the osascript fallback as degraded when the helper is missing", async () => {
    const notifier = new HelperNotifier({ allowOsascriptFallback: true });
    await expect(notifier.status()).resolves.toMatchObject({ available: false, degraded: true });
  });

  it("parses the helper's status payload", async () => {
    const notifier = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "authorized", alertStyle: "banner" }) });
    await expect(notifier.status()).resolves.toMatchObject({ available: true, authorization: "authorized" });
  });

  it("surfaces needsSystemSettings when macOS will not prompt again", async () => {
    // This is the exit-0 shape the helper emits for a denied app. It must arrive as data,
    // not as a thrown error — a non-zero exit would make runHelper keep only `error`.
    const notifier = new HelperNotifier({
      ...fakeHelper({
        ok: false,
        authorization: "denied",
        alertStyle: "banner",
        needsSystemSettings: true,
        error: "notifications denied; macOS will not prompt again",
      }),
    });
    const status = await notifier.requestAuthorization();
    expect(status.authorization).toBe("denied");
    expect(status.needsSystemSettings).toBe(true);
  });

  it("reports no recovery needed once authorized", async () => {
    const notifier = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "authorized", alertStyle: "banner", needsSystemSettings: false }) });
    await expect(notifier.requestAuthorization()).resolves.toMatchObject({ authorization: "authorized", needsSystemSettings: false });
  });

  it("defaults needsSystemSettings to false for older helpers that omit it", async () => {
    const notifier = new HelperNotifier({ ...fakeHelper({ ok: true, authorization: "denied", alertStyle: "banner" }) });
    await expect(notifier.requestAuthorization()).resolves.toMatchObject({ needsSystemSettings: false });
  });

  it("opens System Settings and reports the url", async () => {
    const url = "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.todocue.notifier";
    const notifier = new HelperNotifier({ ...fakeHelper({ ok: true, url }) });
    await expect(notifier.openSystemSettings()).resolves.toEqual({ ok: true, url });
  });

  it("degrades instead of throwing when the helper is missing", async () => {
    const notifier = new HelperNotifier({ helperPath: "/nonexistent/TodoCueNotifier" });
    await expect(notifier.openSystemSettings()).resolves.toEqual({ ok: false, url: null });
    await expect(notifier.status()).resolves.toMatchObject({ available: false, authorization: "unknown" });
  });
});
