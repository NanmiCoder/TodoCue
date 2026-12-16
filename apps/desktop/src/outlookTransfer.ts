import type { Task } from "@todocue/shared";
import { duplicateEvents, type CalendarEvent, type CalendarInput } from "./outlookCalendar.js";

export interface CalendarIdentity {
  uidKeys: Map<string, string>;
  imported: Map<string, string>;
  persistent: boolean;
}

export async function calendarIdentity(events: CalendarEvent[]): Promise<CalendarIdentity> {
  const uidKeys = new Map<string, string>();
  const imported = new Map<string, string>();
  const uids = new Set(events.map(event => event.uid).filter(Boolean));
  try {
    await Promise.all([...uids].map(async uid => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(uid));
      const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      const key = `todocue.ics.${hex}`;
      uidKeys.set(uid, key);
      const id = localStorage.getItem(key);
      if (id) imported.set(uid, id);
    }));
    return { uidKeys, imported, persistent: true };
  } catch {
    return { uidKeys: new Map(), imported: new Map(), persistent: false };
  }
}

export async function importCalendarSelection(
  events: CalendarEvent[], selected: ReadonlySet<number>, tasks: Task[], identity: CalendarIdentity,
  create: (input: CalendarInput) => Promise<Task>,
) {
  const duplicates = duplicateEvents(events, tasks, identity.imported);
  const created: Task[] = [];
  const imported = new Map(identity.imported);
  let persistent = identity.persistent;
  let failed = false;
  for (const [index, event] of events.entries()) {
    if (!selected.has(index) || duplicates.has(index)) continue;
    let task: Task;
    try {
      task = await create(event.input);
    } catch {
      failed = true;
      break;
    }
    created.push(task);
    if (!event.uid) continue;
    imported.set(event.uid, task.id);
    const key = identity.uidKeys.get(event.uid);
    if (key) {
      try { localStorage.setItem(key, task.id); } catch { persistent = false; }
    }
  }
  return { created, failed, identity: { uidKeys: identity.uidKeys, imported, persistent } };
}
