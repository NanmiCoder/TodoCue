import type { CreatePeriodicReminderInput, PeriodicReminder } from "@todocue/shared";

export interface PeriodicDraft {
  sessionId: string;
  key: string;
  original?: PeriodicReminder;
  config: CreatePeriodicReminderInput;
}
export function newPeriodicDraft(
  rule?: PeriodicReminder,
  language = "zh-CN",
): PeriodicDraft {
  return {
    sessionId: crypto.randomUUID(),
    key: crypto.randomUUID(),
    original: rule,
    config: {
      title:
        rule?.title ?? (language !== "en" ? "起来活动一下" : "Time to move"),
      intervalMinutes: rule?.intervalMinutes ?? 30,
      weekdays: rule?.weekdays ?? [1, 2, 3, 4, 5, 6, 7],
      windows: rule?.windows ?? [{ start: "09:00", end: "18:00" }],
      mode: rule?.mode ?? "after_completion",
      followUpMinutes: rule?.followUpMinutes ?? 10,
      enabled: rule?.enabled ?? true,
      timezone:
        rule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  };
}
