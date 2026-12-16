import { useEffect, useId, useRef, useState } from "react";
import { DateTime } from "luxon";
import { client } from "./bridge.js";
import { previewCaptures, submitCaptures, type CaptureRow } from "./captureBatch.js";
import { captureProblem, type CaptureDraft } from "./captureParser.js";
import { Icon } from "./icons.js";
import { chord, isSubmitChord } from "./platform.js";
import { isCompositionKey } from "./quickAdd.js";
import { saveEstimate, type WorkspaceProps } from "./workspace.js";
import "./smartCapture.css";

export { isSmartCapture } from "./captureParser.js";

function CapturePreview({ row, index, single, language, projectsId, problem, update, remove }: {
  row: CaptureRow;
  index: number;
  single: boolean;
  language: WorkspaceProps["language"];
  projectsId: string;
  problem: string | null;
  update: (patch: Partial<CaptureDraft>) => void;
  remove: () => void;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const editorId = useId();
  const en = language === "en";
  const { draft, savedId } = row;
  const open = expanded ?? single;
  const weekday = DateTime.fromISO(draft.date, { zone: draft.timezone }).setLocale(language);
  const kinds = {
    plan: en ? "Planned" : "计划",
    due: en ? "Due" : "截止",
    daily: en ? "Daily" : "每天",
    weekly: en ? "Weekly" : "每周",
  };
  const priorities = en ? { none: "None", high: "High", medium: "Medium", low: "Low" }
    : { none: "无", high: "高", medium: "中", low: "低" };
  const summary = [
    draft.date ? `${kinds[draft.kind]} ${draft.date}` : en ? "Unscheduled" : "未安排",
    draft.kind === "weekly" && weekday.isValid && weekday.toFormat("cccc"),
    draft.time, draft.remind && (en ? "Reminder" : "提醒"),
    draft.project && `#${draft.project}`, draft.priority !== "none" && `!${priorities[draft.priority]}`,
    draft.estimate && `${draft.estimate} ${en ? "min" : "分钟"}`,
  ].filter(Boolean).join(" · ");
  return (
    <section className="surface-card capture-preview">
      <div className="capture-heading">
        <span>{index + 1}</span>
        <input aria-label={en ? `Task ${index + 1} title` : `任务 ${index + 1} 标题`} placeholder={en ? "Task title" : "任务标题"}
          value={draft.title} disabled={!!savedId} onChange={event => update({ title: event.target.value })} />
        <button type="button" className="icon-button" onClick={remove}
          aria-label={savedId ? (en ? "Skip estimate retry" : "放弃重试预估") : (en ? `Remove task ${index + 1}` : `移除任务 ${index + 1}`)}>
          <Icon name="close" />
        </button>
      </div>
      <button type="button" className="capture-summary" aria-expanded={open} aria-controls={editorId} onClick={() => setExpanded(!open)}>
        <span>{summary}{draft.notes && <small>{draft.notes}</small>}</span>
        <Icon name={open ? "up" : "edit"} />
      </button>
      <div id={editorId} hidden={!open}>
        <fieldset disabled={!!savedId} className="capture-fields">
          <label>{en ? "Schedule" : "安排方式"}
            <select value={draft.kind} onChange={event => update({ kind: event.target.value as CaptureDraft["kind"] })}>
              {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label>{draft.kind === "weekly" || draft.kind === "daily" ? (en ? "First date" : "首次日期") : (en ? "Date" : "日期")}
            <input type="date" value={draft.date} onChange={event => update({ date: event.target.value })} />
          </label>
          <label>{en ? "Time" : "时间"}
            <input type="time" step={draft.time.length > 5 ? 1 : 60} value={draft.time}
              onChange={event => update({ time: event.target.value, remind: !!event.target.value && draft.remind })} />
          </label>
          <label className="capture-reminder">
            <input type="checkbox" checked={draft.remind} onChange={event => update({ remind: event.target.checked })} />
            {en ? "Remind then" : "到时提醒"}
          </label>
          <label>{en ? "Project" : "项目"}
            <input list={projectsId} value={draft.project} onChange={event => update({ project: event.target.value })} />
          </label>
          <label>{en ? "Priority" : "优先级"}
            <select value={draft.priority} onChange={event => update({ priority: event.target.value as CaptureDraft["priority"] })}>
              {Object.entries(priorities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label>{en ? "Estimate (min)" : "预估（分钟）"}
            <input type="text" inputMode="numeric" value={draft.estimate} onChange={event => update({ estimate: event.target.value })} />
          </label>
          <label className="capture-notes">{en ? "Notes & links" : "备注与链接"}
            <textarea rows={1} value={draft.notes} onChange={event => update({ notes: event.target.value })} />
          </label>
        </fieldset>
      </div>
      {(problem || row.error) && <p role="alert">
        {savedId && (en ? "Task created. Only the estimate will be retried. " : "任务已创建，仅重试保存预估。")}
        {problem || row.error}
      </p>}
    </section>
  );
}

export function SmartCapture({ language, board, refresh, initialText = "", onDone }: WorkspaceProps & {
  initialText?: string;
  onDone: () => void;
}) {
  const en = language === "en";
  const timezone = board.context.timezone;
  const clock = () => ({ timezone, now: new Date().toISOString() });
  const [source, setSource] = useState(initialText);
  const [rows, setRows] = useState(() => previewCaptures(initialText, clock()));
  const [completed, setCompleted] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [preserved, setPreserved] = useState(false);
  const pending = useRef(false);
  const page = useRef<HTMLElement>(null);
  const projectsId = useId();
  const projects = new Set(board.all.map(task => task.project).filter(Boolean));
  const problems = rows.map(row => captureProblem(row.draft, language));
  const retry = completed !== undefined;
  const ready = rows.length > 0 && !problems.some(Boolean);

  function change(value: string) {
    setPreserved(false);
    setSource(value);
    setRows(previewCaptures(value, clock(), rows));
  }

  useEffect(() => {
    function capture(event: Event) {
      const text = (event as CustomEvent<string>).detail;
      if (text && (source || rows.length || retry || pending.current)) setPreserved(true);
      else if (text) change(text);
      page.current?.querySelector<HTMLTextAreaElement>(".capture-source textarea")?.focus();
    }
    window.addEventListener("todocue:capture", capture);
    return () => window.removeEventListener("todocue:capture", capture);
  }, [source, rows, retry, timezone]);

  function remove(key: string) {
    const remaining = rows.filter(row => row.key !== key);
    setRows(remaining);
    if (!retry) setSource(remaining.map(row => row.source).join("\n"));
  }

  async function save() {
    if (!ready || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const failed = await submitCaptures(rows, language, {
        createTask: (payload, options) => client.createTask(payload, options), saveEstimate,
      });
      setCompleted((completed ?? 0) + rows.length - failed.length);
      setRows(failed);
      refresh();
      if (!failed.length && page.current && !page.current.closest("[inert]")) onDone();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <section ref={page} className="tile frost smart-capture" aria-busy={busy} onKeyDown={event => {
      if (isSubmitChord(event) && !isCompositionKey(event.nativeEvent)) {
        event.preventDefault();
        void save();
      }
    }}>
      <div className="page-scroll">
        <fieldset className="capture-list" disabled={busy}>
          {preserved && <p role="status">{en ? "Your draft is safe. Finish it or paste the selection manually." : "已保留当前草稿。请先完成录入，或手动粘贴选中的文字。"}</p>}
          {!retry && <label className="capture-source">
            <strong>{en ? "One task per line" : "每行一件事"}</strong>
            <textarea autoFocus rows={3} value={source} onChange={event => change(event.target.value)}
              placeholder={en ? "Remind me to call tomorrow at 3pm\nWrite report every Friday at 5pm #Work" : "明天下午3点提醒我开会\n每周五下午5点写周报 #工作"} />
          </label>}
          <div className="capture-info">
            <strong>{en ? `Preview · ${rows.length}` : `预览 · ${rows.length}`}</strong>
            <span>{timezone}</span>
          </div>
          {retry && <p role="status">{en ? `${completed} saved. Only unfinished items remain.` : `已保存 ${completed} 条，仅显示未完成项。`}</p>}
          {!rows.length && !retry && <p className="capture-hint">{en
            ? "Paste a list or a URL. Check the dates, #project, !high and est. 30 min before adding."
            : "可粘贴清单或网址。支持 #项目、!高、预计30分钟，添加前可逐条修改。"}</p>}
          <datalist id={projectsId}>{Array.from(projects, project => <option key={project} value={project ?? ""} />)}</datalist>
          {rows.map((row, index) => <CapturePreview key={row.key} row={row} index={index} single={rows.length === 1}
            language={language} projectsId={projectsId} problem={problems[index] ?? null} remove={() => remove(row.key)}
            update={patch => setRows(current => current.map(item => item.key === row.key
              ? { ...item, error: undefined, draft: { ...item.draft, ...patch } } : item))} />)}
        </fieldset>
      </div>
      <footer className="form-footer">
        <span className="muted">{en ? "Parsed locally" : "仅在本机解析"}</span>
        {retry && !rows.length ? <button type="button" className="pill" onClick={onDone}>{en ? "Done" : "完成"}</button>
          : <button type="button" className="pill" disabled={!ready || busy} onClick={() => void save()}>
            <Icon name={retry ? "repeat" : "plus"} />
            {busy ? (en ? "Saving…" : "保存中…") : retry ? (en ? "Retry" : "重试") : (en ? `Add ${rows.length}` : `添加 ${rows.length} 条`)}
            <kbd>{chord("↵")}</kbd>
          </button>}
      </footer>
    </section>
  );
}
