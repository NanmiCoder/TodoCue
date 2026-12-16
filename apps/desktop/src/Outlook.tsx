import { useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Task } from "@todocue/shared";
import { DateTime } from "luxon";
import { Icon } from "./icons.js";
import { translate } from "./i18n.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import {
  calendarByteLimit, CalendarError, duplicateEvents, eventStart, exportCalendar, parseCalendar, timedEventEnd,
  type CalendarInput, type CalendarIssue, type CalendarPreview,
} from "./outlookCalendar.js";
import { calendarIdentity, importCalendarSelection, type CalendarIdentity } from "./outlookTransfer.js";
import "./outlook.css";

interface Preview extends CalendarPreview {
  name: string;
  tasks: Task[];
  identity: CalendarIdentity;
}

async function existingTasks() {
  const result = await workspaceRequest<{ tasks: Task[] }>("GET", "/tasks?status=todo,done,cancelled,skipped");
  return result.tasks;
}

async function saveCalendar(contents: string) {
  if (isTauri()) return invoke<boolean>("save_outlook_calendar", { contents });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([contents], { type: "text/calendar;charset=utf-8" }));
  link.download = "TodoCue.ics";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  return true;
}

function dateLabel(input: CalendarInput | Task, timezone: string, language: WorkspaceProps["language"]) {
  const start = eventStart(input);
  if (!start) return "";
  if (start.length === 10) {
    const end = input.dueDate && input.dueDate > start ? ` – ${input.dueDate}` : "";
    return `${start}${end} · ${translate(language)("allDay")}`;
  }
  const format = (stamp: string) => DateTime.fromISO(stamp, { zone: timezone }).toFormat("yyyy-MM-dd HH:mm");
  const until = "id" in input ? timedEventEnd(input, start).toISO() : input.dueAt;
  const end = until && Date.parse(until) > Date.parse(start) ? ` – ${format(until)}` : "";
  return `${format(start)}${end} · ${timezone}`;
}

function toggle<Value>(previous: Set<Value>, value: Value) {
  const next = new Set(previous);
  if (!next.delete(value)) next.add(value);
  return next;
}

export function Outlook({ language, board, refresh, openTask, task }: WorkspaceProps) {
  const text = (english: string, chinese: string) => language === "en" ? english : chinese;
  const [mode, setMode] = useState<"import" | "export">(task ? "export" : "import");
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState(new Set<number>());
  const [exportIds, setExportIds] = useState(new Set(task ? [task.id] : []));
  const [includeNotes, setIncludeNotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const timezone = board.context.timezone;
  const importing = mode === "import";
  const issues: Record<CalendarIssue, string> = {
    recurring: text("Recurrence rules and exceptions aren’t supported", "不支持重复规则及例外日期"),
    cancelled: text("Cancelled events", "已取消的日程"),
    timezone: text("Unknown time zone", "无法识别时区"),
    invalid: text("Invalid title, date or time", "标题、日期或时间无效"),
    tooLong: text("Title, notes or ID too long", "标题、备注或标识过长"),
    unsupported: text("Unsupported tasks or duration fields", "不支持日历待办或时长字段"),
  };
  const limit = text("Use a UTF-8 .ics file up to 4 MiB and 1,000 events.", "请使用 UTF-8 编码的 .ics 文件，最多 4 MiB、1,000 条日程。");
  const duplicates = useMemo(() => preview
    ? duplicateEvents(preview.events, [...preview.tasks, ...board.all], preview.identity.imported)
    : new Set<number>(), [preview, board.all]);
  const available = preview?.events.map((_, index) => index).filter(index => !duplicates.has(index)) ?? [];
  const dated = board.all.filter(item => item.status === "todo" && eventStart(item));
  const exporting = dated.filter(item => exportIds.has(item.id));
  const total = importing ? available.length : dated.length;
  const count = importing ? available.filter(index => selected.has(index)).length : exporting.length;

  async function load(file: File) {
    setPreview(undefined);
    setSelected(new Set());
    setMessage("");
    if (!/\.ics$/i.test(file.name) || file.size > calendarByteLimit) return setMessage(limit);
    setBusy(true);
    try {
      let parsed: CalendarPreview;
      try {
        const contents = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        parsed = parseCalendar(contents, timezone);
      } catch (error) {
        return setMessage(error instanceof CalendarError && error.reason === "tooLarge" ? limit :
          text("Could not read this calendar. Check its format and UTF-8 encoding.", "无法读取日历，请检查文件格式和 UTF-8 编码。"));
      }
      const [tasks, identity] = await Promise.all([parsed.events.length ? existingTasks() : [], calendarIdentity(parsed.events)]);
      const repeated = duplicateEvents(parsed.events, tasks, identity.imported);
      setSelected(new Set(parsed.events.map((_, index) => index).filter(index => !repeated.has(index))));
      setPreview({ ...parsed, tasks, identity, name: file.name });
    } catch {
      setMessage(text("Could not check existing tasks. Reopen the file to retry.", "无法核对已有任务，请重新选择文件重试。"));
    } finally {
      setBusy(false);
    }
  }

  async function importSelected() {
    if (!preview || !count || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const tasks = await existingTasks();
      const chosen = new Set(available.filter(index => selected.has(index)));
      const result = await importCalendarSelection(preview.events, chosen, tasks, preview.identity, async input => {
        const response = await workspaceRequest<{ task: Task }>("POST", "/tasks", input);
        return response.task;
      });
      setPreview({ ...preview, tasks: [...tasks, ...result.created], identity: result.identity });
      const added = result.created.length;
      setMessage(text(`Imported ${added} tasks.`, `已导入 ${added} 个任务。`) + (result.failed
        ? text(" Import stopped. Retry the remaining selection.", "导入中断，可重试剩余选项。") : ""));
      if (added || result.failed) refresh();
    } catch {
      setMessage(text("Could not check for duplicates. Nothing added.", "无法核对重复项，未添加任务。"));
    } finally {
      setBusy(false);
    }
  }

  async function exportSelected() {
    if (!count || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const saved = await saveCalendar(exportCalendar(exporting, includeNotes));
      if (saved) setMessage(text("Calendar exported. Import the .ics file into Outlook.", "已导出日历，请在 Outlook 中导入 .ics 文件。"));
    } catch (error) {
      setMessage(error instanceof CalendarError && error.reason === "tooLarge" ? limit :
        text("Export failed. Choose a writable .ics file.", "导出失败，请选择可写入的 .ics 文件。"));
    } finally {
      setBusy(false);
    }
  }

  function selectAll() {
    if (importing) setSelected(new Set(count === total ? [] : available));
    else setExportIds(new Set(count === total ? [] : dated.map(item => item.id)));
  }

  return <section className="outlook-calendar" aria-label="Outlook" aria-busy={busy}>
    <div className="outlook-switch" role="group" aria-label={text("Calendar action", "日历操作")}>
      <button type="button" disabled={busy} aria-pressed={importing} onClick={() => { setMode("import"); setMessage(""); }}>
        <Icon name="calendar" />{text("Import .ics", "导入 .ics")}
      </button>
      <button type="button" disabled={busy} aria-pressed={!importing} onClick={() => { setMode("export"); setMessage(""); }}>
        <Icon name="download" />{text("Export .ics", "导出 .ics")}
      </button>
    </div>
    <p>{text("Exchange files locally with Outlook. No account access or automatic sync.", "通过本地文件与 Outlook 交换日程，不访问账户，也不自动同步。")}</p>
    {importing ? <>
      <input hidden ref={fileInput} type="file" accept=".ics,text/calendar" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void load(file);
      }} />
      <div className="outlook-file">
        <button type="button" disabled={busy} onClick={() => fileInput.current?.click()}>
          <Icon name="folder" />{text("Choose file", "选择文件")}
        </button>
        <span>{preview?.name ?? limit}</span>
      </div>
      <p>{text(`Start → plan, end → deadline. Times without a zone use ${timezone}. Alarms aren’t imported.`,
        `开始时间作为计划，结束时间作为截止。无时区的时间按 ${timezone} 处理，不导入闹钟。`)}</p>
      {preview && <>
        {!preview.events.length && <p>{text("No importable events.", "没有可导入的日程。")}</p>}
        {Object.keys(preview.skipped).length > 0 && <div className="outlook-warning">
          {text("Skipped", "已跳过")} · {Object.entries(preview.skipped).map(([key, amount]) => `${issues[key as CalendarIssue]} (${amount})`).join(" · ")}
        </div>}
        {!preview.identity.persistent && <p>{text("Local storage unavailable. Later imports can match only by title and time.",
          "本地存储不可用，后续导入仅按标题和时间去重。")}</p>}
      </>}
    </> : <>
      <p>{text("Open tasks with a plan or deadline only. Timed events use the deadline, estimate or 30 minutes. Repeating tasks export as single events.",
        "仅导出有计划或截止日期的待办。定时日程按截止时间、预计时长或默认 30 分钟结束。重复任务逐条导出。")}</p>
      <label className="outlook-check"><input type="checkbox" disabled={busy} checked={includeNotes}
        onChange={event => setIncludeNotes(event.currentTarget.checked)} />{text("Include task notes", "包含任务备注")}</label>
      {!dated.length && <p>{text("No dated tasks to export.", "暂无可导出的带日期任务。")}</p>}
    </>}
    {(importing ? preview?.events.length : dated.length) ? <>
      <div className="outlook-actions">
        <button type="button" disabled={busy || !total} onClick={selectAll}>
          {count === total && total ? text("Clear", "取消全选") : text("Select all", "全选")}
        </button>
        <span>{count} / {total}{importing && !!duplicates.size && text(` · ${duplicates.size} duplicates`, ` · ${duplicates.size} 项重复`)}</span>
        <button className="outlook-primary" type="button" disabled={busy || !count} onClick={importing ? importSelected : exportSelected}>
          {importing ? text("Import", "确认导入") : text("Save .ics", "保存 .ics")}
        </button>
      </div>
      <div className="outlook-list">
        {importing ? preview?.events.map(({ input }, index) => <label className="outlook-row" key={index}>
          <input type="checkbox" disabled={busy || duplicates.has(index)} checked={!duplicates.has(index) && selected.has(index)}
            onChange={() => setSelected(previous => toggle(previous, index))} />
          <span><strong>{input.title}</strong><small>{dateLabel(input, timezone, language)}</small>
            {input.notes && <small className="outlook-notes">{input.notes}</small>}</span>
          {duplicates.has(index) && <small>{text("Duplicate", "重复项")}</small>}
        </label>) : dated.map(item => <div className="outlook-row" key={item.id}>
          <label className="outlook-check"><input type="checkbox" disabled={busy} checked={exportIds.has(item.id)}
            onChange={() => setExportIds(previous => toggle(previous, item.id))} />
            <span><strong>{item.title}</strong><small>{dateLabel(item, timezone, language)}</small></span>
          </label>
          <button type="button" disabled={busy} aria-label={text(`Open ${item.title}`, `打开 ${item.title}`)} onClick={() => openTask(item)}><Icon name="open" /></button>
        </div>)}
      </div>
    </> : null}
    <div role="status" aria-live="polite">{busy ? text("Working…", "处理中…") : message}</div>
  </section>;
}
