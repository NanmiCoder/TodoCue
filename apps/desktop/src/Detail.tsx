import { useEffect, useState, useRef } from "react";
import { useIsPresent } from "motion/react";
import type { Reminder, Series, Task } from "@todocue/shared";
import { invoke } from "@tauri-apps/api/core";
import { client, native } from "./bridge.js";
import { Icon, type IconName } from "./icons.js";
import { dateOf, dayLabel, rescheduleUndo, ruleLabel, shiftDate, taskOverdue, zoneLabel } from "./dates.js";
import { RescheduleDialog } from "./RescheduleDialog.js";
import { SnoozeDialog } from "./SnoozeDialog.js";
import { currentReminder } from "./snooze.js";
import { isAgentOrigin, noteLinks, originLabel, splitPrompt } from "./activityLog.js";
import { describeError, isVersionConflict } from "./errors.js";
import type { NotifyInput } from "./toast.js";
import { taskCommands } from "./taskCommands.js";
import { estimateLabel, priorityLabel, timeLabel } from "./metadata.js";
import { AttachmentGallery, AttachmentPreview, type FilePreview } from "./Attachments.js";

export function Detail({
  task,
  language,
  windows = false,
  today,
  online,
  busy,
  eventRevision,
  onEdit,
  onTools,
  onFocus,
  onComplete,
  onUpdated,
  onDeleted,
  onRequestDelete,
  onChanged,
  onError,
  onNotify,
}: {
  task: Task;
  language: string;
  windows?: boolean;
  today: string;
  online: boolean;
  busy: boolean;
  eventRevision: number;
  onEdit: (task: Task) => void;
  onTools?: (task: Task) => void;
  onFocus?: (task: Task) => void;
  onComplete: (task: Task) => Promise<boolean>;
  onUpdated: (task: Task) => void;
  onDeleted: () => void;
  /** Deleting is confirmed by the panel, which also confirms it from the row menu. */
  onRequestDelete: (task: Task) => void;
  onChanged: () => Promise<void>;
  onError: (error: string) => void;
  onNotify: (input: NotifyInput) => void;
}) {
  const mounted = useRef(true);
  const present = useIsPresent();
  const visible = useRef(present);
  visible.current = present;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const zh = language !== "en";
  const text = (chinese: string, english: string) => (zh ? chinese : english);
  const [working, setWorking] = useState(false);
  const [confirm, setConfirm] = useState<"stop" | null>(null);
  const [rescheduling, setRescheduling] = useState<Task | null>(null);
  const [snoozing, setSnoozing] = useState<Task | null>(null);
  const [series, setSeries] = useState<Series | null>(null);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const reminder = currentReminder(task, reminders);
  const [viewing, setViewing] = useState<FilePreview | null>(null);
  const disabled = !online || busy || working;
  const overdue = taskOverdue(task, today);
  // The list can say "10:00" under a "today" heading; a detail field stands alone, so it names the day.
  const instant = (value: string | null) =>
    value ? (dateOf(value, task.timezone) === today ? `${dayLabel(today, language, today)} ` : "") + timeLabel(value, task.timezone, language, today) : null;
  useEffect(() => {
    let cancelled = false;
    if (task.reminderAt)
      void client
        .listReminders({
          taskId: task.id,
          status: task.status === "todo" ? ["pending", "submitted", "failed", "missed"] : undefined,
        })
        .then(({ reminders }) => {
          if (!cancelled) setReminders(reminders);
        })
        .catch(() => { if (!cancelled) setReminders([]); });
    else setReminders([]);
    if (task.seriesId)
      void client
        .getSeries(task.seriesId)
        .then(({ series }) => {
          if (!cancelled) setSeries(series);
        })
        .catch((error) => onError(String(error)));
    return () => {
      cancelled = true;
    };
  }, [task.id, task.seriesId, task.reminderAt, task.status, task.version, eventRevision, online]);
  async function act(
    action: () => Promise<{ task?: Task } | unknown>,
    close = false,
    done?: (result: any) => void,
  ) {
    if (disabled) return;
    setWorking(true);
    try {
      const result = (await action()) as { task?: Task };
      if (result?.task) onUpdated(result.task);
      done?.(result);
      await onChanged();
      if (close && mounted.current && visible.current) onDeleted();
      setConfirm(null);
    } catch (error) {
      onError(describeError(error, language));
      if (isVersionConflict(error)) void onChanged();
    } finally {
      setWorking(false);
    }
  }
  const fields: { label: string; value: string | null; icon: IconName }[] = [
    { label: text("项目", "Project"), value: task.project, icon: "folder" },
    {
      label: text("预计耗时", "Estimate"),
      value: task.estimateMinutes
        ? estimateLabel(task.estimateMinutes, language)
        : null,
      icon: "clock",
    },
    {
      label: text("计划", "Plan"),
      value:
        instant(task.scheduledAt) ??
        (task.scheduledDate
          ? dayLabel(task.scheduledDate, language, today)
          : null),
      icon: "calendar",
    },
    {
      label: text("截止", "Due"),
      value:
        instant(task.dueAt) ??
        (task.dueDate ? dayLabel(task.dueDate, language, today) : null),
      icon: "flag",
    },
    {
      label: text("提醒", "Reminder"),
      value: instant(task.reminderAt),
      icon: "bell",
    },
    { label: text("时区", "Timezone"), value: zoneLabel(task.timezone, language), icon: "globe" },
  ];
  return (
    <section className="tile frost detail-page">
      <div className="detail-scroll">
        <div className="detail-title" data-selectable>
          <span
            className={`detail-status ${overdue ? "overdue" : task.status === "done" ? "accent" : "muted"}`}
          >
            <Icon name={task.status === "done" ? "check" : "clock"} size={12} />
            {overdue ? text("已逾期", "Overdue") : text(
              {
                todo: "待办",
                done: "已完成",
                cancelled: "已取消",
                skipped: "已跳过",
              }[task.status],
              task.status === "todo" ? "To do" : task.status,
            )}
            {task.completedAt && ` · ${instant(task.completedAt)}`}
            {task.priority !== "none" && (
              <span className={`priority-${task.priority}`}>
                <Icon name="priority" size={12} /> {priorityLabel(task.priority, language)}
              </span>
            )}
          </span>
          <h1>{task.title}</h1>
          {noteLinks(task.notes).length > 0 && (
            <div className="detail-links">
              {noteLinks(task.notes).map(({ url, host }) => (
                <button key={url} type="button" className="detail-link" title={url}
                  onClick={() => void (native ? invoke("open_workflow_target", { kind: "https", target: url }) : Promise.resolve(window.open(url, "_blank", "noopener")))
                    .catch(() => onNotify({ message: text("打不开这个链接", "Couldn’t open this link"), kind: "error" }))}>
                  <Icon name="open" size={11} />{text(`打开 ${host}`, `Open ${host}`)}
                </button>
              ))}
            </div>
          )}
          {task.origin && (
            <p className={`detail-origin ${isAgentOrigin(task.origin) ? "is-agent" : ""}`}>
              <Icon name={isAgentOrigin(task.origin) ? "sparkle" : "keyboard"} size={12} />
              {text(`由 ${originLabel(task.origin, language)} 添加 · ${instant(task.createdAt)}`, `Added by ${originLabel(task.origin, language)} · ${instant(task.createdAt)}`)}
            </p>
          )}
          {task.notes && <p>{task.notes}</p>}
        </div>
        {(task.status === "todo" || onTools) && (
          <div className="detail-shortcuts">
            {task.status === "todo" && (
              <button className="pill secondary" disabled={disabled} onClick={() => setRescheduling(task)}>
                <Icon name="calendar" size={14} />{text("改期", "Reschedule")}
              </button>
            )}
            {onTools && (
              <button className="pill secondary" disabled={disabled} onClick={() => onTools(task)}>
                <Icon name="settings" size={14} />{text("任务工具", "Task tools")}
              </button>
            )}
            {onFocus && task.status === "todo" && (
              <button className="pill secondary" disabled={disabled} onClick={() => onFocus(task)}>
                <Icon name="clock" size={14} />{text("专注", "Focus")}
              </button>
            )}
          </div>
        )}
        <div className="surface-card detail-files">
          <h3>
            <Icon name="paperclip" />
            {text("附件", "Attachments")}
            {task.attachments.length > 0 && ` · ${task.attachments.length}`}
            <button
              className="pill secondary"
              onClick={() => onEdit(task)}
              disabled={disabled}
            >
              {windows && !task.attachments.length ? text("添加附件", "Add file") : text("添加 / 管理", "Add / Manage")}
            </button>
          </h3>
          {task.attachments.length === 0 ? (
            !windows && <p className="muted">
              {text(
                "把图片、文档和灵感放在一起。",
                "Keep files, images and ideas together.",
              )}
            </p>
          ) : (
            <AttachmentGallery taskId={task.id} files={task.attachments} online={online} language={language} onOpen={setViewing} onError={onError} />
          )}
        </div>
        <div className="surface-card">
          <h3>
            <Icon name="calendar" />
            {text("安排", "Schedule")}
          </h3>
          {fields
            .filter((field) => field.value)
            .map((field) => (
              <div className="detail-field" data-field={field.icon} data-selectable key={field.label}>
                <Icon name={field.icon} size={14} />
                <span>{field.label}</span>
                <span>{field.value}</span>
              </div>
            ))}
        </div>
        {task.seriesId && (
          <div className="series-block">
            <div>
              <Icon name="repeat" />
              <span>
                {series
                  ? ruleLabel(series.rule, language)
                  : text("重复任务", "Repeating task")}
                {series?.scheduledTime && ` · ${series.scheduledTime}`}
                {series?.status === "stopped" &&
                  ` · ${text("已停止", "Stopped")}`}
              </span>
              {series?.status !== "stopped" && (
                <button
                  className="text-button"
                  disabled={disabled}
                  onClick={() => setConfirm("stop")}
                >
                  {text("停止系列", "Stop series")}
                </button>
              )}
            </div>
            <p className="muted">
              {text(
                "编辑、改期、完成和跳过只影响本次实例。",
                "Edits, moves and completion affect only this instance.",
              )}
            </p>
          </div>
        )}
        {reminder && (
          <p className="reminder-status muted">
            <Icon name="bell" size={12} />
            {{
              pending: reminder.channel === "snoozed" ? text("提醒已延后", "Reminder snoozed") : text("提醒待发送", "Reminder pending"),
              submitted: text("提醒已提交系统", "Reminder sent to system"),
              failed: text("提醒发送失败", "Reminder failed"),
              missed: text("错过的提醒已合并提示", "Missed reminder summarized"),
              cancelled: text("提醒已取消", "Reminder cancelled"),
            }[reminder.status]}
            {reminder.lastError && ` · ${reminder.lastError}`}
          </p>
        )}
      </div>
      <footer className="detail-actions">
        <div className="detail-action-row">
          <button
            className="pill secondary"
            onClick={() => onEdit(task)}
            disabled={disabled}
          >
            <Icon name="edit" />
            {text("编辑", "Edit")}
          </button>
          {task.status === "todo" && (
            <button type="button" className="pill secondary detail-snooze" aria-haspopup="dialog" disabled={disabled}
              onClick={() => setSnoozing(task)}>
              <Icon name="bell" />
              {text("稍后提醒…", "Snooze…")}
            </button>
          )}
          <details className="action-menu detail-more">
            <summary aria-label={text("更多任务操作", "More task actions")}>
              <Icon name="more" />
            </summary>
            <div className="frost">
              {task.status === "todo" && (
                <>
                  <button
                    onClick={event => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      // The app has no model of its own: hand the request to the person's AI assistant,
                      // which writes the steps back through MCP (todocue_add_checklist_items).
                      void navigator.clipboard.writeText(splitPrompt(task, language)).then(
                        () => onNotify({ message: text("已复制，粘贴给你的 AI 助手即可拆成步骤", "Copied. Paste it to your AI assistant to get the steps.") }),
                        () => onNotify({ message: text("没能复制到剪贴板", "Couldn’t copy to the clipboard"), kind: "error" }),
                      );
                    }}
                  >
                    <Icon name="sparkle" size={13} /> {text("交给 AI 拆成步骤", "Break into steps with AI")}
                  </button>
                  <button
                    disabled={disabled}
                    onClick={event => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      setRescheduling(task);
                    }}
                  >
                    {text("改期到明天", "Move to tomorrow")}
                  </button>
                  {task.seriesId && (
                    <button
                      disabled={disabled}
                      onClick={() =>
                        void act(
                          () => taskCommands.skip(task),
                          true,
                        )
                      }
                    >
                      {text("跳过本次", "Skip instance")}
                    </button>
                  )}
                  <button
                    disabled={disabled}
                    onClick={() =>
                      void act(
                        () => taskCommands.cancel(task),
                        true,
                      )
                    }
                  >
                    {text("不做了", "Won't do")}
                  </button>
                </>
              )}
              <button
                className="danger"
                disabled={disabled}
                onClick={() => onRequestDelete(task)}
              >
                {text("删除任务…", "Delete task…")}
              </button>
            </div>
          </details>
        </div>
        <button
          className="pill detail-primary"
          disabled={disabled}
          onClick={() =>
            task.status === "todo"
              ? void onComplete(task).then((success) => {
                  if (success && mounted.current && visible.current)
                    onDeleted();
                })
              : void act(() =>
                  taskCommands.reopen(task),
                )
          }
        >
          <span className="orange-disc">
            <Icon name={task.status === "todo" ? "check" : "repeat"} />
          </span>
          {text(
            task.status === "todo" ? "标记完成" : "重新打开",
            task.status === "todo" ? "Mark complete" : "Reopen",
          )}
        </button>
      </footer>
      {snoozing && snoozing.id === task.id && task.status === "todo" && (
        <SnoozeDialog title={snoozing.title} timezone={snoozing.timezone} language={language}
          disabled={disabled} onCancel={() => setSnoozing(null)}
          onConfirm={until => {
            setSnoozing(null);
            void act(
              () => taskCommands.snooze(snoozing, until),
              false,
              ({ task: updated }: { task: Task }) => onNotify({
                message: `${text("提醒已延后至", "Snoozed until")} ${instant(updated.reminderAt)}`,
              }),
            );
          }} />
      )}
      {rescheduling && (
        <RescheduleDialog tasks={[rescheduling]} date={shiftDate(today, 1)} language={language}
          disabled={disabled} onCancel={() => setRescheduling(null)}
          onConfirm={(date, mode) => {
            setRescheduling(null);
            return act(
              () => taskCommands.reschedule(rescheduling, date, mode),
              false,
              (result: { task: Task }) => onNotify({
                message: `${text("已改期至", "Moved to")} ${dayLabel(date, language, today)}`,
                undo: rescheduleUndo(rescheduling, result.task),
              }),
            );
          }} />
      )}
      {confirm && (
        <div className="confirmation frost" role="alertdialog">
          <h3>{text("停止这个重复系列？", "Stop this series?")}</h3>
          <p>
            {text(
              "今天之后尚未开始的实例会被取消，历史记录保留。",
              "Future instances are cancelled. History is kept.",
            )}
          </p>
          <button
            className="pill danger"
            disabled={disabled}
            onClick={() =>
              void act(
                () =>
                  client.stopSeries(task.seriesId!, {
                    expectedVersion: series?.version,
                  }),
                false,
                (result: { cancelledTaskIds?: string[] }) =>
                  onNotify({
                    message: text(
                      `已停止系列，取消了 ${result?.cancelledTaskIds?.length ?? 0} 个未来实例`,
                      `Series stopped; ${result?.cancelledTaskIds?.length ?? 0} future instances cancelled`,
                    ),
                  }),
              )
            }
          >
            {text("停止系列", "Stop series")}
          </button>
          <button className="text-button" onClick={() => setConfirm(null)}>
            {text("取消", "Cancel")}
          </button>
        </div>
      )}
      {viewing && <AttachmentPreview preview={viewing} language={language} onClose={() => setViewing(null)} onError={onError} />}
    </section>
  );
}
