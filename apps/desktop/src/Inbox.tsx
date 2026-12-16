import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  INBOX_BATCH_LIMIT, type InboxBatchInput, type InboxReminder, type Priority, type Task,
} from "@todocue/shared";
import { client } from "./bridge.js";
import { dayLabel, instantLabel, shiftDate } from "./dates.js";
import { describeError, errorCode, isInvalidState, isNotFound, isVersionConflict } from "./errors.js";
import { applyInboxChange, undoInboxChange, type InboxChange, type InboxUndo } from "./inboxCommands.js";
import {
  batchTarget, batchUpdate, clearPlan, filterInbox, inInbox, inboxRows, moveToInbox,
  staleSelection, unplanned, type InboxFilter, type InboxMode, type InboxRow,
} from "./inboxModel.js";
import { isCompositionKey, QuickAddRequest } from "./quickAdd.js";
import { RescheduleDialog } from "./RescheduleDialog.js";
import { SnoozeDialog } from "./SnoozeDialog.js";
import { snoozeLabel, snoozeTime, snoozeZone } from "./snooze.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./inbox.css";

type InboxProps = WorkspaceProps & { mode: InboxMode };

const priorities = {
  en: { high: "High", medium: "Medium", low: "Low", none: "No priority" },
  "zh-CN": { high: "高", medium: "中", low: "低", none: "无优先级" },
};
const filters: Record<WorkspaceProps["language"], Record<InboxFilter, string>> = {
  en: {
    all: "All", unplanned: "Unscheduled", missed: "Missed", submitted: "Notified · still open",
    snoozed: "Snoozed", failed: "Failed", retrying: "Retrying", pending: "Awaiting delivery",
  },
  "zh-CN": {
    all: "全部", unplanned: "未排期", missed: "错过", submitted: "已通知未完成",
    snoozed: "已延后", failed: "发送失败", retrying: "重试中", pending: "待发送",
  },
};

function BatchFields({ tasks, all, language, apply }: {
  tasks: Task[];
  all: Task[];
  language: WorkspaceProps["language"];
  apply: (input: InboxBatchInput) => void;
}) {
  const en = language === "en";
  const projects = useId();
  const [field, setField] = useState("");
  const [project, setProject] = useState("");
  const [priority, setPriority] = useState<Priority>("high");
  const names = useMemo(() => [...new Set(all.map(task => task.project).filter(Boolean))], [all]);
  const value = project.trim();
  return <>
    <select aria-label={en ? "More changes" : "更多修改"} value={field} onChange={event => setField(event.target.value)}>
      <option value="">{en ? "More changes…" : "更多修改…"}</option>
      <option value="project">{en ? "Project" : "项目"}</option>
      <option value="priority">{en ? "Priority" : "优先级"}</option>
      <option value="plan" disabled={tasks.every(unplanned)}>{en ? "Remove plan" : "清除计划"}</option>
      <option value="inbox" disabled={tasks.every(inInbox)}>{en ? "Move to Inbox" : "移入暂存箱"}</option>
    </select>
    {field === "project" && <div className="inbox-line inbox-wide">
      <input type="text" maxLength={100} value={project} list={projects} aria-label={en ? "Project" : "项目"}
        placeholder={en ? "Choose or type a project" : "选择或输入项目"} onChange={event => setProject(event.target.value)} />
      <datalist id={projects}>{names.map(name => name && <option key={name} value={name} />)}</datalist>
      <button type="button" disabled={!value || tasks.every(task => task.project === value)}
        onClick={() => apply(batchUpdate(tasks, { project: value }))}>{en ? "Apply" : "应用"}</button>
      <button type="button" disabled={tasks.every(task => !task.project)}
        onClick={() => apply(batchUpdate(tasks, { project: null }))}>{en ? "Clear project" : "清空项目"}</button>
    </div>}
    {field === "priority" && <div className="inbox-line inbox-wide">
      <select aria-label={en ? "Priority" : "优先级"} value={priority} onChange={event => setPriority(event.target.value as Priority)}>
        {Object.entries(priorities[language]).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button type="button" disabled={tasks.every(task => task.priority === priority)}
        onClick={() => apply(batchUpdate(tasks, { priority }))}>{en ? "Apply priority" : "应用优先级"}</button>
    </div>}
    {field === "plan" && <div className="inbox-line inbox-wide">
      <p>{en ? "Keep deadlines and reminders. Tasks are not deleted." : "保留截止时间和提醒，不删除任务。"}</p>
      <button type="button" disabled={tasks.every(unplanned)} onClick={() => apply(batchUpdate(tasks, clearPlan))}>
        {en ? "Remove plan" : "确认清除计划"}
      </button>
    </div>}
    {field === "inbox" && <div className="inbox-line inbox-wide">
      <p>{en ? "Clear plans, deadlines and reminders. Tasks stay open in All." : "清除计划、截止时间和提醒。任务仍保留在「全部」中，不会删除。"}</p>
      <button type="button" disabled={tasks.every(inInbox)} onClick={() => apply(batchUpdate(tasks, moveToInbox))}>
        {en ? "Confirm move to Inbox" : "确认移入暂存箱"}
      </button>
    </div>}
  </>;
}

function taskSummary(task: Task, language: WorkspaceProps["language"], today: string) {
  const en = language === "en";
  const instant = (value: string) => instantLabel(value, task.timezone, language, today);
  const plan = task.scheduledAt ? instant(task.scheduledAt) : task.scheduledDate ? dayLabel(task.scheduledDate, language, today) : null;
  const due = task.dueAt ? instant(task.dueAt) : task.dueDate ? dayLabel(task.dueDate, language, today) : null;
  return [
    plan ?? (inInbox(task) ? en ? "Inbox" : "暂存" : filters[language].unplanned),
    due && `${en ? "Due " : "截止 "}${due}`,
    task.project,
    task.priority !== "none" && (en ? `${priorities[language][task.priority]} priority` : `${priorities[language][task.priority]}优先级`),
  ].filter(Boolean).join(" · ");
}

export function Inbox(props: InboxProps) {
  return <InboxPage key={props.mode} {...props} />;
}

function InboxPage({ board, language, refresh, openTask, mode }: InboxProps) {
  const en = language === "en";
  const center = mode === "reminders";
  const today = board.context.today;
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [page, setPage] = useState(0);
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<InboxRow[]>([]);
  const [reminders, setReminders] = useState<InboxReminder[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(center);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const [snoozing, setSnoozing] = useState<string | null>(null);
  const [undoAction, setUndoAction] = useState<InboxUndo | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const quick = useRef(new QuickAddRequest());
  const locked = useRef(false);
  const container = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!center) return;
    let current = true;
    setLoading(true);
    workspaceRequest<{ reminders: InboxReminder[] }>("GET", "/inbox").then(result => {
      if (!current) return;
      setReminders(result.reminders);
      setReadError(false);
    }).catch(() => {
      if (current) setReadError(true);
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [center, board, revision]);

  const rows = useMemo(() => inboxRows(mode, board.all, reminders, search), [mode, board.all, reminders, search]);
  const matches = useMemo(() => filterInbox(rows, filter), [rows, filter]);
  const pages = Math.max(1, Math.ceil(matches.length / INBOX_BATCH_LIMIT));
  const position = Math.min(page, pages - 1);
  const start = position * INBOX_BATCH_LIMIT;
  const visible = matches.slice(start, start + INBOX_BATCH_LIMIT);
  const stale = staleSelection(selected, visible);
  const tasks = selected.map(row => row.task);
  const timezone = snoozing ?? snoozeZone(tasks, board.context.timezone);
  const chosen = new Set(tasks.map(task => task.id));
  const options: InboxFilter[] = center ? ["all", "missed", "submitted", "snoozed", "failed", "retrying", "pending"] : ["all", "unplanned"];
  const blocked = busy || readError || loading;

  function reset(nextPage = 0) {
    setPage(nextPage);
    setSelected([]);
    setMoving(false);
    setSnoozing(null);
  }

  function reload() {
    reset();
    setRevision(value => value + 1);
    refresh();
  }

  async function write(operation: () => Promise<void>, undoing = false) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await operation();
      reload();
    } catch (reason) {
      setMoving(false);
      if (isVersionConflict(reason) || isNotFound(reason) || isInvalidState(reason)) {
        if (undoing) setUndoAction(null);
        setError(undoing ? en ? "Undo no longer available. Refreshed." : "无法撤销，任务或批次已变化。已刷新。"
          : isInvalidState(reason) ? en ? "No applicable changes. Refreshed." : "没有可应用的更改，已刷新。"
          : describeError(reason, language));
        reload();
      } else if (errorCode(reason) === "VALIDATION_ERROR") {
        setError(en ? "Check the fields and reminder time, then try again." : "请检查输入内容和提醒时间后重试。");
      } else {
        setError(en ? "Could not confirm the change. Refresh before retrying." : "无法确认操作结果，请先刷新再重试。");
      }
    } finally {
      if (container.current) container.current.scrollTop = 0;
      locked.current = false;
      setBusy(false);
    }
  }

  async function apply(input: InboxChange) {
    if (blocked || stale || !tasks.length) return;
    await write(async () => {
      const result = await applyInboxChange(input);
      setUndoAction(result.undo);
      setMessage(input.action === "snooze" && input.until
        ? `${en ? `Snoozed ${result.count} until` : `${result.count} 项提醒已延后至`} ${snoozeLabel(input.until, timezone)}`
        : en ? `Updated: ${result.count}` : `已更新 ${result.count} 项`);
    });
  }

  function snooze(until: string) {
    setSnoozing(null);
    void apply({ action: "snooze", until, items: tasks.map(batchTarget) });
  }

  function undo() {
    if (!undoAction) return;
    void write(async () => {
      const result = await undoInboxChange(undoAction);
      setUndoAction(null);
      const expired = result.expiredReminders;
      setMessage((en ? `Restored: ${result.count}` : `已恢复 ${result.count} 项`) + (expired
        ? en ? ` · Expired reminders skipped: ${expired}` : `，跳过 ${expired} 个已过期提醒` : ""));
    }, true);
  }

  function capture() {
    if (locked.current || !title.trim()) return;
    const payload = { title: title.trim() };
    const operation = quick.current.begin(payload);
    if (!operation) return;
    void write(async () => {
      try {
        await client.createTask(payload, { idempotencyKey: operation.key });
        if (quick.current.commit(operation)) setTitle("");
        setSearch("");
        setMessage(en ? "Saved to Inbox." : "已保存到暂存箱。");
      } finally {
        quick.current.settle();
      }
    });
  }

  return <section ref={container} className="inbox-page page-scroll" aria-busy={busy || loading}>
    <p className="inbox-hint">{center
      ? en ? "Current reminders for open tasks. Snooze changes only the reminder, starting from now." : "仅显示未完成任务的当前提醒。延后从现在算起，只改提醒时间。"
      : mode === "inbox" ? en ? "Capture ideas without a plan, deadline or reminder. They stay in All, not Trash." : "先记下想法，不设计划、截止时间或提醒。暂存任务仍在「全部」中，不是回收站。"
      : en ? "Unscheduled tasks may still have deadlines or reminders. Inbox tasks have neither." : "未排期任务仍可有截止时间或提醒；暂存任务三者都没有。"}</p>
    {mode === "inbox" && <form className="inbox-line" onSubmit={event => { event.preventDefault(); capture(); }}>
      <input value={title} maxLength={500} required aria-label={en ? "New idea" : "新想法"}
        placeholder={en ? "Capture an idea…" : "随手记下想法…"}
        onKeyDown={event => { if (event.key === "Enter" && isCompositionKey(event.nativeEvent)) event.preventDefault(); }}
        onChange={event => { quick.current.edited(); setTitle(event.target.value); }} />
      <button className="inbox-main" disabled={!title.trim() || busy}>{en ? "Save" : "暂存"}</button>
    </form>}
    <div className="inbox-line">
      <input type="search" value={search} aria-label={en ? "Search" : "搜索"} disabled={busy}
        placeholder={en ? "Title, project or notes" : "搜索标题、项目或备注"}
        onChange={event => { setSearch(event.target.value); reset(); }} />
      <button type="button" disabled={busy} onClick={() => { setError(""); reload(); }}>{en ? "Refresh" : "刷新"}</button>
    </div>
    {mode !== "inbox" && <div className="inbox-line inbox-filters" role="group" aria-label={en ? "Filter" : "筛选"}>
      {options.map(option => <button key={option} type="button" disabled={busy} aria-pressed={filter === option}
        onClick={() => { setFilter(option); reset(); }}>
        {filters[language][option]} <span>{filterInbox(rows, option).length}</span>
      </button>)}
    </div>}
    {readError && <p role="alert">{en ? "Could not load reminders. Refresh to retry." : "提醒加载失败，请刷新重试。"}</p>}
    {error && <p role="alert">{error}</p>}
    {(message || undoAction) && <div className="inbox-line inbox-result" role="status">
      <span>{message}</span>
      {undoAction && <button type="button" disabled={busy} onClick={undo}>{undoAction.kind === "reschedule"
        ? en ? "Undo reschedule" : "撤销改期" : en ? "Undo last batch" : "撤销上次批量操作"}</button>}
    </div>}
    {stale && <p role="alert">{en ? "Selection changed elsewhere. Clear it and select again." : "已选任务或提醒发生变化，请清空选择后重新勾选。"}</p>}
    {loading && !reminders.length && <p role="status">{en ? "Loading…" : "加载中…"}</p>}
    {!matches.length && !loading && !readError && <p className="inbox-empty">{search || filter !== "all"
      ? en ? "No matching tasks." : "没有符合条件的任务。"
      : center ? en ? "No reminders to handle." : "暂无待处理提醒。"
      : mode === "inbox" ? en ? "Inbox is empty." : "暂存箱是空的。" : en ? "No open tasks." : "暂无未完成任务。"}</p>}
    {(visible.length > 0 || selected.length > 0) && <div className="inbox-line inbox-selection">
      <button type="button" disabled={blocked || stale} onClick={() => setSelected(visible)}>
        {pages > 1 ? en ? "Select page" : "全选本页" : en ? "Select all" : "全选"}
      </button>
      {!!tasks.length && <button type="button" disabled={busy} onClick={() => reset(position)}>{en ? "Clear" : "取消选择"}</button>}
      <span>{en ? `${tasks.length} selected / ${matches.length}` : `已选 ${tasks.length} / ${matches.length}`}</span>
    </div>}
    {!!tasks.length && !stale && <fieldset className="inbox-line inbox-actions" disabled={blocked} aria-label={en ? "Bulk actions" : "批量操作"}>
      <button type="button" className="inbox-main" onClick={() => setMoving(true)}>{en ? "Reschedule…" : "改期…"}</button>
      <button type="button" onClick={() => apply({ action: "complete", items: tasks.map(batchTarget) })}>
        {en ? `Complete (${tasks.length})` : `完成 (${tasks.length})`}
      </button>
      {center ? <>
        {[10, 60].map(minutes => <button key={minutes} type="button" onClick={() => {
          const result = snoozeTime({ amount: String(minutes), unit: "minutes" }, timezone, Date.now());
          if ("until" in result) snooze(result.until);
          else setError(en ? "Check the reminder time zone." : "请检查提醒时区。");
        }}>{en ? `Snooze ${minutes}m` : `延后 ${minutes} 分钟`}</button>)}
        <button type="button" aria-haspopup="dialog" onClick={() => setSnoozing(timezone)}>
          {en ? "Custom snooze…" : "自定义延后…"}
        </button>
      </> : <BatchFields tasks={tasks} all={board.all} language={language} apply={apply} />}
    </fieldset>}
    {snoozing && !stale && !!tasks.length && <SnoozeDialog language={language} disabled={blocked} timezone={snoozing}
      title={tasks.length === 1 ? tasks[0]!.title : en ? `${tasks.length} reminders · Same instant` : `${tasks.length} 项提醒 · 统一提醒时刻`}
      onCancel={() => setSnoozing(null)} onConfirm={snooze} />}
    {moving && !stale && !!tasks.length && <RescheduleDialog tasks={tasks} date={shiftDate(today, 1)} language={language}
      disabled={blocked} onCancel={() => setMoving(false)} onConfirm={(date, mode) => apply({ action: "reschedule", tasks, date, mode })} />}
    {pages > 1 && <div className="inbox-line">
      <button type="button" disabled={!position || busy} onClick={() => reset(position - 1)}>{en ? "Previous" : "上一页"}</button>
      <span>{position + 1} / {pages}</span>
      <button type="button" disabled={position === pages - 1 || busy} onClick={() => reset(position + 1)}>{en ? "Next" : "下一页"}</button>
    </div>}
    <ul className="inbox-list">
      {visible.map(row => {
        const { task, reminder } = row;
        const checked = chosen.has(task.id);
        return <li key={task.id} className={checked ? "inbox-chosen" : ""}>
          <label><input type="checkbox" checked={checked} disabled={blocked || stale}
            aria-label={en ? `Select ${task.title}` : `选择 ${task.title}`}
            onChange={() => setSelected(previous => checked ? previous.filter(item => item.task.id !== task.id) : [...previous, row])} /></label>
          <button type="button" disabled={busy} onClick={() => openTask(task)}>
            <strong>{task.title}</strong>
            {task.reminderAt && <span className="inbox-timing" data-kind={reminder?.kind}>
              {reminder ? filters[language][reminder.kind] : en ? "Reminder" : "提醒"} · {instantLabel(task.reminderAt, task.timezone, language, today)}
            </span>}
            <span>{taskSummary(task, language, today)}</span>
            {reminder?.lastError && <span className="inbox-failure">{reminder.lastError}</span>}
          </button>
        </li>;
      })}
    </ul>
  </section>;
}
