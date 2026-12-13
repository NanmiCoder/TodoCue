import type { CreateTaskInput, Task } from "@todocue/shared";
import { DateTime, Duration, IANAZone } from "luxon";

export const calendarByteLimit = 4 * 1024 * 1024;
export const calendarEventLimit = 1000;
export type CalendarIssue = "recurring" | "cancelled" | "timezone" | "invalid" | "tooLong" | "unsupported";
export type CalendarInput = Pick<CreateTaskInput, "title" | "notes" | "scheduledAt" | "scheduledDate" | "dueAt" | "dueDate" | "timezone">;
export interface CalendarEvent { uid: string; input: CalendarInput }
export interface CalendarPreview { events: CalendarEvent[]; skipped: Partial<Record<CalendarIssue, number>> }
export class CalendarError extends Error {
  constructor(readonly reason: CalendarIssue | "tooLarge") { super(reason); }
}

const windowsZones = new Map(Object.entries({
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time": "America/Denver",
  "Central Standard Time": "America/Chicago",
  "Eastern Standard Time": "America/New_York",
  "Atlantic Standard Time": "America/Halifax",
  "Alaskan Standard Time": "America/Anchorage",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Romance Standard Time": "Europe/Paris",
  "Central Europe Standard Time": "Europe/Budapest",
  "China Standard Time": "Asia/Shanghai",
  "Taipei Standard Time": "Asia/Taipei",
  "Singapore Standard Time": "Asia/Singapore",
  "India Standard Time": "Asia/Kolkata",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "New Zealand Standard Time": "Pacific/Auckland",
}));

interface Property { name: string; value: string; zone?: string; type?: string }

function readProperty(line: string): Property | null {
  let quoted = false;
  let start = 0;
  const fields: string[] = [];
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    if (quoted || (char !== ":" && char !== ";")) continue;
    if (fields.length > 100) return null;
    fields.push(line.slice(start, index));
    if (char === ":") {
      const property: Property = { name: fields[0]!.toUpperCase(), value: line.slice(index + 1) };
      for (const parameter of fields.slice(1)) {
        const split = parameter.indexOf("=");
        const key = parameter.slice(0, split).toUpperCase();
        const value = parameter.slice(split + 1).replace(/^"(.*)"$/, "$1");
        if (key === "TZID") property.zone = value;
        if (key === "VALUE") property.type = value.toUpperCase();
      }
      return property;
    }
    start = index + 1;
  }
  return null;
}

function decodeText(text = "") {
  return text.replace(/\\([nN,;\\])/g, (_, char: string) => /[nN]/.test(char) ? "\n" : char).trim();
}

function parseTime(property: Property, localZone: string) {
  const { value, type, zone } = property;
  const day = /^\d{8}$/.test(value);
  const utc = value.endsWith("Z");
  if ((!day && !/^\d{8}T\d{6}Z?$/.test(value)) || (type && type !== (day ? "DATE" : "DATE-TIME")) || (utc && zone)) {
    throw new CalendarError("invalid");
  }
  const timezone = day || utc || !zone ? localZone : windowsZones.get(zone) ?? zone;
  if (timezone.length > 100 || !IANAZone.isValidZone(timezone)) throw new CalendarError("timezone");
  const instant = DateTime.fromISO(value, { zone: day || utc ? "UTC" : timezone });
  if (!instant.isValid || instant.year < 1 || instant.toFormat(day ? "yyyyMMdd" : "yyyyMMdd'T'HHmmss") !== value.replace(/Z$/, "")) {
    throw new CalendarError("invalid");
  }
  const first = instant.getPossibleOffsets().sort((left, right) => left.toMillis() - right.toMillis())[0]!;
  return { day, timezone, instant: first };
}

function parseEvent(properties: Map<string, Property>, localZone: string): CalendarEvent {
  if (properties.get("STATUS")?.value.toUpperCase() === "CANCELLED") throw new CalendarError("cancelled");
  if (["RRULE", "EXRULE", "RDATE", "EXDATE", "RECURRENCE-ID"].some(key => properties.has(key))) {
    throw new CalendarError("recurring");
  }
  const title = decodeText(properties.get("SUMMARY")?.value).replace(/\n/g, " ");
  const notes = [decodeText(properties.get("DESCRIPTION")?.value), decodeText(properties.get("LOCATION")?.value)]
    .filter(Boolean).join("\n\n");
  const uid = decodeText(properties.get("UID")?.value);
  const startProperty = properties.get("DTSTART");
  if (!title || !startProperty) throw new CalendarError("invalid");
  if (title.length > 500 || notes.length > 4000 || uid.length > 1024) throw new CalendarError("tooLong");
  const start = parseTime(startProperty, localZone);
  const endProperty = properties.get("DTEND");
  let end = endProperty && parseTime(endProperty, localZone);
  const durationProperty = properties.get("DURATION");
  if (durationProperty) {
    if (end) throw new CalendarError("invalid");
    const value = durationProperty.value.replace(/^\+/, "");
    if (value.length > 40 || !/^P(?:\d+W|(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/.test(value)
      || value.endsWith("T") || (start.day && value.includes("T"))) throw new CalendarError("unsupported");
    const duration = Duration.fromISO(value);
    if (!duration.isValid || duration.toMillis() <= 0) throw new CalendarError("invalid");
    const instant = start.instant.plus(duration);
    if (!instant.isValid || instant.year > 9999) throw new CalendarError("invalid");
    end = { ...start, instant };
  }
  if (end && (end.day !== start.day || end.instant <= start.instant)) throw new CalendarError("invalid");
  const allDay = start.day || properties.get("X-MICROSOFT-CDO-ALLDAYEVENT")?.value.toUpperCase() === "TRUE";
  const input: CalendarInput = { title, notes: notes || null, timezone: start.timezone };
  if (allDay) {
    input.scheduledDate = start.instant.toISODate();
    if (end) {
      const until = end.instant.setZone(start.instant.zone).minus({ days: 1 }).toISODate()!;
      if (until < input.scheduledDate!) throw new CalendarError("invalid");
      if (until > input.scheduledDate!) input.dueDate = until;
    }
  } else {
    input.scheduledAt = start.instant.toUTC().toISO();
    if (end) input.dueAt = end.instant.toUTC().toISO();
  }
  return { uid, input };
}

const eventFields = new Set(["SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND", "UID", "STATUS",
  "X-MICROSOFT-CDO-ALLDAYEVENT", "DURATION", "RRULE", "EXRULE", "RDATE", "EXDATE", "RECURRENCE-ID"]);

export function parseCalendar(text: string, localZone: string): CalendarPreview {
  if (new TextEncoder().encode(text).byteLength > calendarByteLimit) throw new CalendarError("tooLarge");
  if (/\0/.test(text)) throw new CalendarError("invalid");
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?|\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const preview: CalendarPreview = { events: [], skipped: {} };
  const skip = (issue: CalendarIssue) => { preview.skipped[issue] = (preview.skipped[issue] ?? 0) + 1; };
  const components: string[] = [];
  const properties = new Map<string, Property>();
  let invalid = false;
  let cancelled = false;
  let closed = false;
  let count = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const field = readProperty(line);
    if (!field || !field.name) {
      if (components[1] !== "VEVENT") throw new CalendarError("invalid");
      invalid = true;
      continue;
    }
    const { name, value } = field;
    if (name === "BEGIN") {
      const component = value.toUpperCase();
      if (closed || !component || (!components.length && component !== "VCALENDAR") || components.length > 12) {
        throw new CalendarError("invalid");
      }
      if (components.length === 1 && (component === "VEVENT" || component === "VTODO")) {
        if (++count > calendarEventLimit) throw new CalendarError("tooLarge");
        if (component === "VTODO") skip("unsupported");
        properties.clear();
        invalid = false;
      }
      components.push(component);
    } else if (name === "END") {
      if (components.pop() !== value.toUpperCase()) throw new CalendarError("invalid");
      if (!components.length) closed = true;
      if (components.length !== 1 || value.toUpperCase() !== "VEVENT") continue;
      try {
        if (invalid) throw new CalendarError("invalid");
        preview.events.push(parseEvent(properties, localZone));
      } catch (error) {
        if (!(error instanceof CalendarError) || error.reason === "tooLarge") throw error;
        skip(error.reason);
      }
    } else if (!components.length) {
      throw new CalendarError("invalid");
    } else if (components.length === 1 && name === "METHOD" && value.toUpperCase() === "CANCEL") {
      cancelled = true;
    } else if (components.length === 2 && components[1] === "VEVENT" && eventFields.has(name)) {
      if (properties.has(name) && !["RDATE", "EXDATE"].includes(name)) invalid = true;
      properties.set(name, field);
    }
  }
  if (!closed || components.length) throw new CalendarError("invalid");
  return cancelled ? { events: [], skipped: { cancelled: count } } : preview;
}

function taskUid(id: string) { return `todocue-${id}@todocue.local`; }

export function eventStart(task: CalendarInput) {
  return task.scheduledAt ?? task.scheduledDate ?? task.dueAt ?? task.dueDate;
}

export function timedEventEnd(task: Task, start: string) {
  const instant = DateTime.fromISO(start, { zone: "utc" }).startOf("second");
  const deadline = task.dueAt && DateTime.fromISO(task.dueAt, { zone: "utc" }).startOf("second");
  return deadline && deadline > instant ? deadline : instant.plus({ minutes: task.estimateMinutes || 30 });
}

function signature(task: CalendarInput) {
  const start = eventStart(task);
  const when = start && start.length > 10 ? Math.floor(Date.parse(start) / 1000) : start;
  return JSON.stringify([task.title.trim().replace(/\s+/g, " ").normalize().toLowerCase(), when]);
}

export function duplicateEvents(events: CalendarEvent[], tasks: Task[], imported: ReadonlyMap<string, string> = new Map()) {
  const taskIds = new Set(tasks.map(task => task.id));
  const uids = new Set(tasks.map(task => taskUid(task.id)));
  const signatures = new Set(tasks.map(signature));
  const duplicates = new Set<number>();
  events.forEach(({ uid, input }, index) => {
    const key = signature(input);
    if ((uid && (uids.has(uid) || taskIds.has(imported.get(uid) ?? ""))) || signatures.has(key)) {
      duplicates.add(index);
    } else {
      if (uid) uids.add(uid);
      signatures.add(key);
    }
  });
  return duplicates;
}

function encodeText(value: string) {
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/[\\,;]/g, "\\$&").replace(/\r\n?|\n/g, "\\n");
}

function foldLine(line: string) {
  let result = "";
  let size = 0;
  for (const char of line) {
    const point = char.codePointAt(0)!;
    const bytes = point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
    if (size + bytes > 75) {
      result += "\r\n ";
      size = 1;
    }
    result += char;
    size += bytes;
  }
  return result;
}

function utcStamp(instant: DateTime) {
  if (!instant.isValid || instant.year < 1 || instant.year > 9999) throw new CalendarError("invalid");
  return instant.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
}

export function exportCalendar(tasks: Task[], includeNotes: boolean, now = new Date()): string {
  if (tasks.length > calendarEventLimit) throw new CalendarError("tooLarge");
  const stamp = utcStamp(DateTime.fromJSDate(now, { zone: "utc" }));
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//TodoCue//Calendar//EN", "CALSCALE:GREGORIAN"];
  for (const task of tasks) {
    const start = eventStart(task);
    if (!start || task.status !== "todo") continue;
    lines.push("BEGIN:VEVENT", `UID:${encodeText(taskUid(task.id))}`, `DTSTAMP:${stamp}`, `SUMMARY:${encodeText(task.title)}`);
    if (includeNotes && task.notes) lines.push(`DESCRIPTION:${encodeText(task.notes)}`);
    if (start.length === 10) {
      const day = DateTime.fromISO(start, { zone: "utc" });
      const last = task.dueDate && task.dueDate > start ? DateTime.fromISO(task.dueDate, { zone: "utc" }) : day;
      const end = last.plus({ days: 1 });
      if (!day.isValid || !end.isValid || end.year > 9999) throw new CalendarError("invalid");
      lines.push(`DTSTART;VALUE=DATE:${day.toFormat("yyyyMMdd")}`, `DTEND;VALUE=DATE:${end.toFormat("yyyyMMdd")}`);
    } else {
      const instant = DateTime.fromISO(start, { zone: "utc" });
      lines.push(`DTSTART:${utcStamp(instant)}`, `DTEND:${utcStamp(timedEventEnd(task, start))}`);
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  const contents = lines.map(foldLine).join("\r\n") + "\r\n";
  if (new TextEncoder().encode(contents).byteLength > calendarByteLimit) throw new CalendarError("tooLarge");
  return contents;
}
