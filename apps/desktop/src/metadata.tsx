import type { CSSProperties } from "react";
import type { Task } from "@todocue/shared";
import { dayLabel, dateOf, instantLabel, taskOverdue } from "./dates.js";
import { Icon } from "./icons.js";
import { phrases, translate } from "./i18n.js";
import { originLabel } from "./activityLog.js";

export function timeLabel(
  instant: string,
  timezone: string,
  language: string,
  today?: string,
) {
  return instantLabel(instant, timezone, language, today);
}
export function estimateLabel(minutes: number, language: string) {
  if (minutes < 60) return phrases(language).estimateMinutes(minutes);
  const hours = Math.floor(minutes / 60),
    rest = minutes % 60;
  return phrases(language).estimateHours(hours, rest);
}
export function priorityLabel(priority: Task["priority"], language: string) {
  if (priority === "none") return undefined;
  return translate(language)(({ low: "priorityLow", medium: "priorityMedium", high: "priorityHigh" } as const)[priority]);
}
/** A stable hue per project name, so a project's dot has the same colour wherever it appears. */
export function projectHue(project: string) {
  let hash = 0;
  for (const char of project) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % 360;
}
export function TaskMetadata({
  task,
  language,
  today,
  showProject = true,
  omitTodayTime = false,
  compactToday = false,
  markPriority = true,
}: {
  task: Task;
  language: string;
  today?: string;
  showProject?: boolean;
  omitTodayTime?: boolean;
  compactToday?: boolean;
  /** Every priority gets a flag at the start of the line, its fill and colour saying how urgent:
   *  low outlined, important solid ink, urgent solid red. The tick circle is the same on every row. */
  markPriority?: boolean;
}) {
  const zh = language !== "en";
  const scheduled = task.scheduledAt
    ? timeLabel(task.scheduledAt, task.timezone, language, today)
    : task.scheduledDate
      ? dayLabel(task.scheduledDate, language, today)
      : null;
  const due = task.dueAt
    ? timeLabel(task.dueAt, task.timezone, language, today)
    : task.dueDate
      ? dayLabel(task.dueDate, language, today)
      : null;
  const omit = task.scheduledAt
    ? omitTodayTime && dateOf(task.scheduledAt, task.timezone) === today
    : compactToday && !!today && task.scheduledDate === today;
  const overdue = taskOverdue(task, today ?? dateOf(new Date().toISOString(), task.timezone));
  // In today's list a date-only deadline of today is already the "Due today" heading.
  const omitDue = compactToday && !!today && task.dueDate === today && !overdue;
  return (
    <span className="task-meta">
      {markPriority && task.priority !== "none" && (
        <span className="priority-flag" data-level={task.priority}><Icon name="flag" size={11} /></span>
      )}
      {scheduled && !omit && <span>{scheduled}</span>}
      {due && !omitDue && (
        <span className={overdue ? "overdue" : ""}>
          {compactToday && <Icon name="clock" size={12} />}
          {zh ? "截止 " : "Due "}
          {due}
        </span>
      )}
      {showProject && task.project && (
        <span className="project-badge" style={{ "--project-hue": projectHue(task.project) } as CSSProperties}>{task.project}</span>
      )}
      {task.estimateMinutes ? (
        <span>{estimateLabel(task.estimateMinutes, language)}</span>
      ) : null}
      {task.attachments.length > 0 && (
        <span>
          <Icon name="paperclip" size={10} />
          {task.attachments.length}
        </span>
      )}
      {task.reminderAt && <Icon name="bell" size={10} />}
      {task.origin && (
        <span className={`origin-badge ${task.origin.startsWith("mcp") ? "is-agent" : ""}`}
          title={(language === "en" ? "Added by " : "由 ") + originLabel(task.origin, language) + (language === "en" ? "" : " 添加")}>
          <Icon name={task.origin.startsWith("mcp") ? "sparkle" : "keyboard"} size={10} />
          {task.origin.startsWith("mcp") ? "AI" : "CLI"}
        </span>
      )}
      {task.seriesId && <Icon name="repeat" size={10} />}
    </span>
  );
}
