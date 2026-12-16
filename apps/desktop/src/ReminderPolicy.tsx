import { useEffect, useRef, useState } from "react";
import { platform } from "./platform.js";
import { describeError } from "./errors.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./reminderPolicy.css";

interface WeekdayWindow {
  start: string;
  end: string;
}

interface PolicySnapshot {
  policy: { privacy: boolean; workdays: WeekdayWindow | null; meetingQuiet?: boolean };
  quietUntil: string | null;
  quietStartsAt: string | null;
  focusUntil: string | null;
  timezone: string;
}

const path = "/reminder-policy";

export function ReminderPolicy({ board, language, refresh, openTask }: WorkspaceProps) {
  const en = language === "en";
  const [data, setData] = useState<PolicySnapshot>();
  const [custom, setCustom] = useState("");
  const [draft, setDraft] = useState<WeekdayWindow>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const requestId = useRef(0);
  const retry = () => setReload(value => value + 1);

  useEffect(() => {
    const id = ++requestId.current;
    workspaceRequest<PolicySnapshot>("GET", path).then(snapshot => {
      if (requestId.current !== id) return;
      setData(snapshot);
      setError("");
    }).catch(reason => {
      if (requestId.current === id) setError(describeError(reason, language));
    });
    return () => { requestId.current++; };
  }, [board, language, reload]);

  useEffect(() => {
    window.addEventListener("focus", retry);
    const deadlines = [data?.quietStartsAt, data?.quietUntil, data?.focusUntil].flatMap(value => value ? [Date.parse(value)] : []);
    const next = Math.min(...deadlines);
    const timer = Number.isFinite(next) ? window.setTimeout(retry, Math.max(1000, Math.min(86400_000, next - Date.now() + 100))) : undefined;
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", retry);
    };
  }, [data]);

  async function save(changes: { privacy?: boolean; minutes?: 30 | 60; until?: string | null; workdays?: WeekdayWindow | null; meetingQuiet?: boolean }) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const snapshot = await workspaceRequest<PolicySnapshot>("PATCH", path, changes);
      requestId.current++;
      setData(snapshot);
      if (changes.workdays !== undefined) setDraft(undefined);
      if (changes.until !== undefined) setCustom("");
      refresh();
    } catch (reason) {
      setError(describeError(reason, language));
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <div className="reminder-policy" role={error ? "alert" : "status"}>
    {error || (en ? "Loading reminders…" : "正在加载提醒设置…")}
    {error && <button onClick={retry}>{en ? "Retry" : "重试"}</button>}
  </div>;
  const { policy, quietUntil, focusUntil, timezone } = data;
  const workdays = draft ?? policy.workdays ?? { start: "09:00", end: "12:00" };
  const valid = workdays.start && workdays.end && workdays.start !== workdays.end;
  const format = (instant: string) => new Date(instant).toLocaleString(language, {
    timeZone: timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const upcoming = board.all.filter(task => task.status === "todo" && task.reminderAt && Date.parse(task.reminderAt) > Date.now())
    .sort((left, right) => left.reminderAt!.localeCompare(right.reminderAt!)).slice(0, 3);

  return <div className="reminder-policy">
    <fieldset disabled={busy}>
      <div className="rp-row">
        <h3>{en ? "Do not disturb" : "勿扰模式"}</h3>
        {quietUntil && <button onClick={() => save({ until: null })}>{en ? "End now" : "立即解除"}</button>}
      </div>
      <div role="status" className="rp-status" data-quiet={!!quietUntil}>
        {quietUntil ? (en ? `Quiet until ${format(quietUntil)}` : `勿扰至 ${format(quietUntil)}`)
          : (en ? "Do not disturb is off" : "未开启勿扰")}
      </div>
      {focusUntil && <small>{en ? `Focus until ${format(focusUntil)}. Only urgent reminders get through when Do not disturb is off.`
        : `专注至 ${format(focusUntil)}。未开启勿扰时，仅紧急任务会提醒。`}</small>}
      <div className="rp-row">
        <button onClick={() => save({ minutes: 30 })}>{en ? "30 minutes" : "30 分钟"}</button>
        <button onClick={() => save({ minutes: 60 })}>{en ? "1 hour" : "1 小时"}</button>
      </div>
      <div className="rp-row">
        <input type="datetime-local" aria-label={en ? "Quiet until" : "指定勿扰结束时间"} value={custom}
          onChange={event => setCustom(event.target.value)} />
        <button disabled={!custom} onClick={() => save({ until: custom })}>{en ? "Set end time" : "设为结束时间"}</button>
      </div>
      <small>{en ? `Times use ${timezone}. When quiet time ends, pending reminders appear in one summary. Habit reminders are skipped.`
        : `使用 ${timezone} 时区。解除后，未处理的提醒合并为一条汇总；习惯提醒直接略过。`}</small>
    </fieldset>
    <fieldset disabled={busy}>
      <div className="rp-row">
        <h3>{en ? "Monday to Friday" : "工作日勿扰"}</h3>
        {policy.workdays && <button onClick={() => save({ workdays: null })}>{en ? "Disable" : "停用"}</button>}
      </div>
      <div className="rp-row">
        <input type="time" aria-label={en ? "Start time" : "工作日开始时间"} value={workdays.start}
          onChange={event => setDraft({ ...workdays, start: event.target.value })} />
        <span>–</span>
        <input type="time" aria-label={en ? "End time" : "工作日结束时间"} value={workdays.end}
          onChange={event => setDraft({ ...workdays, end: event.target.value })} />
        <button disabled={!valid || (!!policy.workdays && !draft)} onClick={() => save({ workdays })}>
          {policy.workdays ? (en ? "Save" : "保存") : (en ? "Enable" : "启用")}
        </button>
      </div>
      {policy.workdays && <small>{en ? "Active on weekdays" : "周一至周五已启用"} · {policy.workdays.start}–{policy.workdays.end}
        {policy.workdays.start > policy.workdays.end && (en ? " (+1 day)" : "（次日）")}</small>}
      {!valid && <small>{en ? "Choose different start and end times." : "请选择不同的开始和结束时间。"}</small>}
    </fieldset>
    <label className="rp-row rp-privacy">
      <span>{en ? "Hide notification titles and text" : "隐藏通知标题和正文"}</span>
      <input type="checkbox" checked={policy.privacy} disabled={busy} onChange={event => save({ privacy: event.target.checked })} />
    </label>
    {platform === "windows" && (
      <label className="rp-row rp-privacy">
        <span>
          {en ? "Hold reminders during meetings" : "开会时自动静默"}
          <small>{en ? "While a camera or microphone is in use, ordinary reminders wait and arrive together afterwards. Urgent ones still come through."
            : "摄像头或麦克风在用时，普通提醒先等着，会后一起补发；紧急提醒照常弹出。"}</small>
        </span>
        <input type="checkbox" checked={policy.meetingQuiet !== false} disabled={busy} onChange={event => save({ meetingQuiet: event.target.checked })} />
      </label>
    )}
    {error && <div role="alert">{error}</div>}
    <section>
      <h3>{en ? "Reminder timing" : "提醒节奏"}</h3>
      <small>{en ? "High: at the set time, then twice more at 5-minute intervals if still open. Medium: 10 minutes early and at the set time. Other tasks: once. Simultaneous task reminders are grouped."
        : "紧急（高）：准时提醒，未处理时每 5 分钟再提醒一次，最多追发两次。重要（中）：提前 10 分钟和准时各提醒一次。其他任务只提醒一次。同时到点的任务合并提醒。"}</small>
      {!policy.privacy && upcoming.map(task => <button className="rp-task" key={task.id} onClick={() => openTask(task)}>
        <span>{task.title}</span><time dateTime={task.reminderAt!}>{format(task.reminderAt!)}</time>
      </button>)}
    </section>
  </div>;
}
