import { useCallback, useEffect, useRef, useState } from "react";
import { describeError, isInvalidState, isVersionConflict } from "./errors.js";
import { Icon } from "./icons.js";
import { estimateLabel } from "./metadata.js";
import { saveEstimate, workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./focus.css";

const presets = [15, 25, 45, 60];
const maxMinutes = 1440;

interface Summary {
  id: string;
  taskId: string | null;
  title: string;
  durationSeconds: number;
  elapsedSeconds: number;
  spentSeconds: number;
  estimateMinutes: number | null;
}

interface Current extends Summary {
  version: number;
  paused: boolean;
  pausedBy: "user" | "away" | null;
  autoPause: boolean;
  endsAt: number | null;
  remainingSeconds: number;
}

interface Snapshot {
  active: Current | null;
  last: (Summary & { reason: "elapsed" | "finished" | "task" }) | null;
}

export function focusClock(seconds: number) {
  const fields = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) fields.unshift(Math.floor(seconds / 3600));
  return fields.map(value => String(value).padStart(2, "0")).join(":");
}

export function focusProgress(session: Current, now: number) {
  const remaining = session.endsAt === null ? session.remainingSeconds
    : Math.max(0, Math.min(session.remainingSeconds, Math.ceil((session.endsAt - now) / 1000)));
  const delta = session.remainingSeconds - remaining;
  return { remaining, elapsed: session.elapsedSeconds + delta, spent: session.spentSeconds + delta };
}

export function focusComparison(seconds: number, estimate: number | null, language: string) {
  const en = language === "en";
  if (!estimate) return en ? "No estimate" : "未设置估时";
  const diff = seconds - estimate * 60;
  const label = estimateLabel(estimate, language);
  if (!diff) return en ? `On estimate · ${label}` : `符合估时 · ${label}`;
  const change = focusClock(Math.abs(diff));
  return en ? `Est. ${label} · ${change} ${diff > 0 ? "over" : "under"}`
    : `预估 ${label} · ${diff > 0 ? "超出" : "少用"} ${change}`;
}

export function Focus(props: WorkspaceProps) {
  const { board, language, openTask, refresh, task } = props;
  const en = language === "en";
  const free = en ? "Free focus" : "自由专注";
  const [view, setView] = useState<Snapshot>();
  const [now, setNow] = useState(Date.now);
  const [taskId, setTaskId] = useState(task?.id ?? "");
  const [estimate, setEstimate] = useState<string | null>(null);
  const [minutes, setMinutes] = useState("25");
  const [autoPause, setAutoPause] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const writing = useRef(false);
  const revision = useRef(0);
  const active = view?.active;
  const last = view?.last;
  const selected = board.all.find(item => item.id === taskId && item.status === "todo");
  const linked = board.all.find(item => item.id === (active ?? last)?.taskId);
  const duration = Number(minutes);
  const valid = Number.isInteger(duration) && duration >= 1 && duration <= maxMinutes;
  const estimated = estimate ?? selected?.estimateMinutes?.toString() ?? "";
  const validEstimate = Number.isInteger(Number(estimated)) && Number(estimated) >= 0 && Number(estimated) <= 43_200;
  const save = selected && estimate !== null && Number(estimated) !== (selected.estimateMinutes ?? 0);
  const progress = active ? focusProgress(active, now) : null;
  const remaining = progress?.remaining ?? (valid ? duration * 60 : 0);

  const load = useCallback(async () => {
    if (writing.current) return;
    const ticket = ++revision.current;
    try {
      const snapshot = await workspaceRequest<Snapshot>("GET", "/focus");
      if (ticket !== revision.current) return;
      setView(snapshot);
      setNow(Date.now());
    } catch (failure) {
      if (ticket === revision.current) setError(describeError(failure, language));
    }
  }, [language]);

  useEffect(() => {
    setTaskId(task?.id ?? "");
    setEstimate(null);
  }, [task?.id]);
  useEffect(() => { void load(); }, [board, load]);
  useEffect(() => {
    const onVisibility = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    return () => {
      revision.current++;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
    };
  }, [load]);
  useEffect(() => {
    const end = active?.endsAt;
    if (!end) return;
    let timer: number;
    const tick = () => {
      if (document.hidden) return;
      const current = Date.now();
      setNow(current);
      timer = current >= end ? window.setTimeout(() => void load(), 250)
        : window.setTimeout(tick, (end - current - 1) % 1000 + 1);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [active, load]);

  async function submit(name: "start" | "pause" | "resume" | "extend" | "finish", extra?: number) {
    if (writing.current) return;
    writing.current = true;
    const ticket = ++revision.current;
    setBusy(true);
    setError("");
    try {
      if (name === "start" && selected && save) await saveEstimate(selected.id, Number(estimated));
      const body = name === "start" ? { minutes: duration, taskId: selected?.id ?? null, autoPause, language }
        : { id: active?.id, expectedVersion: active?.version, minutes: extra };
      const snapshot = await workspaceRequest<Snapshot>("POST", `/focus/${name}`, body);
      if (ticket === revision.current) {
        setEstimate(null);
        setView(snapshot);
        setNow(Date.now());
      }
    } catch (failure) {
      if (ticket === revision.current) setError(isVersionConflict(failure) || isInvalidState(failure)
        ? en ? "The session changed. Check the timer and try again." : "专注状态已变化，请确认计时后重试。"
        : describeError(failure, language));
    } finally {
      writing.current = false;
      setBusy(false);
      refresh();
      if (ticket === revision.current) void load();
    }
  }

  const title = (summary: Summary) => summary.taskId ? summary.title : free;
  const details = (summary: Summary, elapsed: number, spent: number) => (
    <div className="focus-stats">
      <div>{en ? "This session" : "本次专注"}<strong>{focusClock(elapsed)}</strong></div>
      {summary.taskId ? <>
        <div>{en ? "Task total" : "任务累计"}<strong>{focusClock(spent)}</strong></div>
        <p>{focusComparison(spent, summary.estimateMinutes, language)}</p>
      </> : <div>{en ? "Target" : "计划时长"}<strong>{focusClock(summary.durationSeconds)}</strong></div>}
    </div>
  );
  return (
    <section className="focus-pane tile frost" aria-label={en ? "Focus" : "专注"} aria-busy={busy}>
      <div className="page-scroll">
        {error && <div className="focus-error" role="alert">
          <span>{error}</span>
          <button type="button" disabled={busy} onClick={() => { setError(""); void load(); }}>{en ? "Refresh" : "刷新"}</button>
        </div>}
        {!view && !error && <p role="status">{en ? "Loading timer…" : "正在读取计时…"}</p>}
        {view && <>
          <div className="focus-face graphite">
            <div className="focus-state">
              <span className={`dot ${active && !active.paused ? "active" : ""}`} />
              {active ? active.paused ? active.pausedBy === "away" ? en ? "Paused while away" : "离开时已自动暂停"
                : en ? "Paused" : "已暂停" : en ? "Focusing" : "专注中" : en ? "Focus timer" : "专注计时"}
            </div>
            <div className={`focus-dial${remaining >= 3600 ? " focus-hours" : ""}`}>
              <span role="timer">{focusClock(remaining)}</span>
              <svg aria-hidden="true" viewBox="0 0 48 48">
                <circle cx="24" cy="24" r="19" />
                <circle cx="24" cy="24" r="19" pathLength="1" strokeDasharray="1"
                  strokeDashoffset={active && progress ? progress.elapsed / active.durationSeconds : 0} />
              </svg>
            </div>
            {active && <button type="button" disabled={!linked} className="focus-title" onClick={() => linked && openTask(linked)}>
              {title(active)} {linked && <Icon name="open" size={12} />}
            </button>}
          </div>
          {active && progress ? <>
            <fieldset disabled={busy || progress.remaining === 0} className="focus-actions">
              <button type="button" className="pill" onClick={() => void submit(active.paused ? "resume" : "pause")}>
                {active.paused ? en ? "Resume" : "继续" : en ? "Pause" : "暂停"}
              </button>
              <button type="button" className="pill secondary" onClick={() => void submit("finish")}>
                <Icon name="check" size={14} />{en ? "Finish early" : "提前结束"}
              </button>
              {[5, 15].map(extra => <button type="button" className="pill secondary" key={extra}
                disabled={active.durationSeconds + extra * 60 > maxMinutes * 60} onClick={() => void submit("extend", extra)}>
                +{extra} {en ? "min" : "分钟"}
              </button>)}
            </fieldset>
            <div className="surface-card">{details(active, progress.elapsed, progress.spent)}</div>
            {active.autoPause && !active.paused && <p className="muted">{en ? "Pauses after 3 minutes away." : "离开电脑 3 分钟后自动暂停。"}</p>}
          </> : <>
            {last && <div className="surface-card focus-result">
              <p role="status" className="muted">{last.reason === "elapsed" ? en ? "Focus complete" : "专注时间到" : en ? "Last session" : "上次专注"}</p>
              <button type="button" disabled={!linked} className="focus-title" onClick={() => linked && openTask(linked)}>
                {title(last)} {linked && <Icon name="open" size={12} />}
              </button>
              {details(last, last.elapsedSeconds, last.spentSeconds)}
            </div>}
            <fieldset className="focus-setup" disabled={busy}>
              <label>{en ? "Task (optional)" : "关联任务（可选）"}
                <select value={selected?.id ?? ""} onChange={event => { setTaskId(event.target.value); setEstimate(null); }}>
                  <option value="">{free}</option>
                  {board.all.filter(item => item.status === "todo").map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
                </select>
              </label>
              {selected && <label className="focus-inline">{en ? "Task estimate (min)" : "任务预估（分钟）"}
                <input type="number" inputMode="numeric" min={0} max={43200} step={1} value={estimated}
                  placeholder="—" aria-invalid={!validEstimate} onChange={event => setEstimate(event.target.value)} />
              </label>}
              <div className="focus-presets" role="group" aria-label={en ? "Presets (minutes)" : "预设时长（分钟）"}>
                {presets.map(value => <button type="button" key={value} aria-pressed={duration === value}
                  onClick={() => setMinutes(String(value))}>{value}</button>)}
              </div>
              <label className="focus-inline">{en ? "Duration (min)" : "自定义时长（分钟）"}
                <input type="number" inputMode="numeric" min={1} max={maxMinutes} step={1} value={minutes}
                  aria-invalid={!valid} onChange={event => setMinutes(event.target.value)} />
              </label>
              {!valid && <p role="alert">{en ? "Enter 1–1440 whole minutes." : "请输入 1–1440 之间的整数分钟。"}</p>}
              {selected && !validEstimate && <p role="alert">{en ? "Estimate: 0–43200 whole minutes." : "预估请输入 0–43200 之间的整数分钟。"}</p>}
              <label className="focus-check">
                <input type="checkbox" checked={autoPause} onChange={event => setAutoPause(event.target.checked)} />
                {en ? "Pause after 3 minutes away" : "离开电脑 3 分钟后自动暂停"}
              </label>
              <button type="button" className="pill" disabled={!valid || !!selected && !validEstimate} onClick={() => void submit("start")}>
                <span className="orange-disc"><Icon name="clock" size={15} /></span>
                {save ? en ? "Save estimate & start" : "保存预估并开始" : en ? "Start focus" : "开始专注"}
              </button>
            </fieldset>
          </>}
        </>}
      </div>
    </section>
  );
}
