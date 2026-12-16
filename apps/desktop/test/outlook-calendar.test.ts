import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Board } from "@todocue/client";
import { CreateTaskInput, type Task } from "@todocue/shared";
import {
  calendarByteLimit, calendarEventLimit, duplicateEvents, exportCalendar, parseCalendar,
} from "../src/outlookCalendar.js";
import { calendarIdentity, importCalendarSelection } from "../src/outlookTransfer.js";
import { Outlook } from "../src/Outlook.js";
import { workspaceRequest } from "../src/workspace.js";

vi.mock("../src/workspace.js", () => ({ workspaceRequest: vi.fn() }));

const calendar = (...items: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...items, "END:VCALENDAR", ""].join("\r\n");
const event = (...fields: string[]) => ["BEGIN:VEVENT", ...fields, "END:VEVENT"].join("\r\n");
const parse = (...items: string[]) => parseCalendar(calendar(...items), "America/Los_Angeles");
const task = (changes: Partial<Task> = {}) => ({
  id: "t_12", title: "Review", status: "todo", timezone: "Asia/Shanghai", scheduledDate: "2026-12-11", ...changes,
}) as Task;
const now = new Date("2026-12-11T18:00:03.000Z");

afterEach(() => vi.unstubAllGlobals());

describe("Outlook calendar import", () => {
  it("supports positive durations and rejects conflicting end fields", () => {
    const { events, skipped } = parse(
      event("SUMMARY:Conference", "DTSTART;VALUE=DATE:20261223", "DURATION:P3D"),
      event("SUMMARY:Bus", "DTSTART:20261223T100000Z", "DURATION:PT45M"),
      event("SUMMARY:Invalid", "DTSTART:20261223", "DURATION:P3D", "DTEND:20261225"),
    );
    expect(events[0]?.input.dueDate).toBe("2026-12-25");
    expect(events[1]?.input.dueAt).toBe("2026-12-23T10:45:00.000Z");
    expect(skipped.invalid).toBe(1);
  });

  it("unfolds text, handles quoted parameters and ignores remote attachments, HTML and nested alarms", () => {
    const contents = calendar(event(
      'SUMMARY;ALTREP="https://example.org/a;b":代办\\, 下一步', "\t：交流\\;复盘",
      "DTSTART:20260910T131500Z", "DTEND:20260910T141500Z", "DESCRIPTION:One\\nTwo\\\\new",
      "LOCATION:Seattle\\, WA", "ATTACH:https://example.org/private", "X-ALT-DESC:<img src='https://example.org/'>",
      "BEGIN:VALARM", "DESCRIPTION:ignore", "ACTION:DISPLAY", "END:VALARM",
    ));
    const { events } = parseCalendar(`\uFEFF${contents.replace(/\r\n/g, "\n")}`, "Asia/Shanghai");
    expect(events).toHaveLength(1);
    expect(CreateTaskInput.parse(events[0]!.input)).toEqual({
      title: "代办, 下一步：交流;复盘", notes: "One\nTwo\\new\n\nSeattle, WA", timezone: "Asia/Shanghai",
      scheduledAt: "2026-09-10T13:15:00.000Z", dueAt: "2026-09-10T14:15:00.000Z",
    });
  });

  it("resolves Windows, IANA, floating, ambiguous and UTC times without the machine timezone", () => {
    const { events } = parse(
      event("SUMMARY:Summer", 'DTSTART;TZID="Eastern Standard Time":20260702T090000'),
      event("SUMMARY:Winter", "DTSTART;TZID=America/New_York:20260102T090000"),
      event("SUMMARY:Floating", "DTSTART:20260702T090000"),
      event("SUMMARY:Overlap", "DTSTART;TZID=America/New_York:20261101T013000"),
      event("SUMMARY:UTC", "DTSTART:20260702T090000Z"),
    );
    expect(events.map(item => item.input.scheduledAt)).toEqual([
      "2026-07-02T13:00:00.000Z", "2026-01-02T14:00:00.000Z", "2026-07-02T16:00:00.000Z",
      "2026-11-01T05:30:00.000Z", "2026-07-02T09:00:00.000Z",
    ]);
    expect(events[0]!.input.timezone).toBe("America/New_York");
  });

  it("preserves calendar days and treats date DTEND as exclusive, even across DST", () => {
    const { events } = parse(
      event("SUMMARY:Holiday", "DTSTART;VALUE=DATE:20260307", "DTEND;VALUE=DATE:20260310"),
      event("SUMMARY:One day", "DTSTART;VALUE=DATE:20260612", "DTEND;VALUE=DATE:20260613"),
      event("SUMMARY:Outlook", "DTSTART;TZID=China Standard Time:20261201T000000", "X-MICROSOFT-CDO-ALLDAYEVENT:TRUE"),
    );
    expect(events[0]?.input).toMatchObject({ scheduledDate: "2026-03-07", dueDate: "2026-03-09" });
    expect(events[1]?.input.scheduledDate).toBe("2026-06-12");
    expect(events[1]?.input.dueDate).toBeUndefined();
    expect(events[2]?.input.scheduledDate).toBe("2026-12-01");
    expect(events.every(item => !item.input.scheduledAt)).toBe(true);
  });

  it("skips bad data and unsupported recurrence instead of silently adding a first instance", () => {
    const fields = ["SUMMARY:Example", "DTSTART:20261211T150000Z"];
    const { events, skipped } = parse(
      event(...fields, "RRULE:FREQ=DAILY"), event(...fields, "RECURRENCE-ID:20261211T150000Z"),
      event(...fields, "EXDATE:20261212T150000Z"), event(...fields, "STATUS:CANCELLED"),
      event("SUMMARY:Gap", "DTSTART;TZID=America/New_York:20260308T023000"),
      event("SUMMARY:Mismatch", "DTSTART:20260230"), event("DTSTART:20260701"),
      event("SUMMARY:Lost", "DTSTART;TZID=Foo/Bar:20261211T150000"), event(...fields, "DTEND:20261211T140000Z"),
      event(...fields, "DTEND;VALUE=DATE:20261212"), event(...fields, `DESCRIPTION:${"a".repeat(4001)}`),
      event(...fields),
    );
    expect(events).toHaveLength(1);
    expect(skipped).toEqual({ invalid: 5, recurring: 3, timezone: 1, cancelled: 1, tooLong: 1 });
    expect(parse("METHOD:CANCEL", event(...fields)).events).toEqual([]);
  });

  it("rejects malformed, oversized and unbounded calendars before importing", () => {
    expect(() => parseCalendar("not a calendar", "UTC")).toThrow("invalid");
    expect(() => parse("BEGIN:VEVENT", "SUMMARY:Missing end")).toThrow("invalid");
    expect(() => parse("a".repeat(calendarByteLimit))).toThrow("tooLarge");
    expect(() => parse(...Array.from({ length: calendarEventLimit + 1 }, () => event()))).toThrow("tooLarge");
  });
});

describe("Outlook calendar export", () => {
  it("uses stable UIDs, CRLF and UTF-8 folding, and blocks property injection", () => {
    const title = "处理报告📚".repeat(22) + ";network, audit\\end";
    const notes = "One\r\nATTACH:https://example.org/injection\nTwo,three;four\\n";
    const source = task({ title, notes, dueDate: "2026-12-13" });
    const contents = exportCalendar([source], true, now);
    expect(contents).toContain("UID:todocue-t_12@todocue.local\r\nDTSTAMP:20261211T180003Z");
    expect(contents).toContain("DTSTART;VALUE=DATE:20261211\r\nDTEND;VALUE=DATE:20261214");
    expect(contents).not.toContain("\r\nATTACH:");
    expect(contents).toMatch(/END:VCALENDAR\r\n$/);
    expect(contents.split("\r\n").every(line => Buffer.byteLength(line) <= 75)).toBe(true);
    const { events } = parseCalendar(contents, "Pacific/Auckland");
    expect(events[0]?.input).toMatchObject({ title, notes: notes.replace("\r\n", "\n"), dueDate: "2026-12-13" });
    expect(exportCalendar([source], false, now)).not.toContain("DESCRIPTION:");
  });

  it("exports timed plans, due-only fallbacks and no undated or closed tasks", () => {
    const source = task({ scheduledDate: null, scheduledAt: "2026-12-11T18:15:00.000Z", estimateMinutes: 45 });
    const contents = exportCalendar([
      source, task({ scheduledDate: null, dueAt: "2026-12-11T21:00:00Z" }), task({ scheduledDate: null }), task({ status: "done" }),
    ], false, now);
    expect(contents.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(contents).toContain("DTSTART:20261211T181500Z\r\nDTEND:20261211T190000Z");
    expect(contents).toContain("DTSTART:20261211T210000Z\r\nDTEND:20261211T213000Z");
    expect(exportCalendar([{ ...source, dueAt: "2026-12-11T18:20:00Z" }], false, now)).toContain("DTEND:20261211T182000Z");
  });
});

describe("calendar import selection", () => {
  it("renders a local file picker and explicit export selection without reading calendar data", () => {
    const chosen = task({ notes: "Private notes", scheduledDate: null, scheduledAt: "2026-12-11T18:15:00.000Z" });
    const board = { all: [chosen], context: { timezone: "UTC" } } as Board;
    const props = { board, refresh: vi.fn(), openTask: vi.fn(), startFocus: vi.fn() };
    const picker = renderToStaticMarkup(createElement(Outlook, { ...props, language: "zh-CN" }));
    expect(picker).toContain("选择文件");
    expect(picker).toContain('type="file"');
    const exporting = renderToStaticMarkup(createElement(Outlook, { ...props, language: "en", task: chosen }));
    expect(exporting).toContain("Save .ics");
    expect(exporting).toContain("2026-12-11 18:45");
    expect(exporting).not.toContain("Private notes");
    expect(workspaceRequest).not.toHaveBeenCalled();
  });

  it("recognizes existing tasks, repeated UIDs, title/time matches and re-imported exports", () => {
    const { events } = parse(
      event("SUMMARY:Review", "DTSTART:20261211"), event("SUMMARY:First", "UID:abc", "DTSTART:20261212"),
      event("SUMMARY:Renamed", "UID:abc", "DTSTART:20261213"), event("SUMMARY:FIRST", "DTSTART:20261212"),
      event("SUMMARY:Renamed", "UID:todocue-t_12@todocue.local", "DTSTART:20261214"),
    );
    expect([...duplicateEvents(events, [task({ status: "done" })])]).toEqual([0, 2, 3, 4]);
  });

  it("rechecks the latest tasks, preserves partial results and records only hashed UID keys", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    const { events } = parse(...[11, 12, 13, 14].map(day => event("SUMMARY:Review", `UID:private-${day}`, `DTSTART:202612${day}`)));
    const create = vi.fn().mockResolvedValueOnce(task({ id: "new-id", scheduledDate: "2026-12-12" })).mockRejectedValueOnce(new Error("offline"));
    const result = await importCalendarSelection(events, new Set([0, 1, 3]), [task()], await calendarIdentity(events), create);
    expect(create.mock.calls.map(([input]) => input.scheduledDate)).toEqual(["2026-12-12", "2026-12-14"]);
    expect(result.created).toHaveLength(1);
    expect(result.failed).toBe(true);
    expect([...storage.keys()]).toEqual([expect.stringMatching(/^todocue\.ics\.[a-f0-9]{64}$/)]);
    const identity = await calendarIdentity(events);
    expect([...duplicateEvents(events, [task({ title: "Different", id: "new-id" })], identity.imported)]).toEqual([1]);
    expect(duplicateEvents(events, [], identity.imported).size).toBe(0);
  });
});
