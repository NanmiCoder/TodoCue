import { useEffect, useRef, useState } from "react";
import type { PlannerSettings, PlannerSnapshot, Task } from "@todocue/shared";
import { copyText } from "./bridge.js";
import { weekdayLabels } from "./dates.js";
import { describeError } from "./errors.js";
import { Icon } from "./icons.js";
import { dailyReport, makePlan, type PlanItem, type WorkEstimates } from "./planning.js";
import { RescheduleDialog } from "./RescheduleDialog.js";
import { taskCommands } from "./taskCommands.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./planner.css";

interface PlannerData {
  snapshot: PlannerSnapshot;
  work: WorkEstimates;
}

export function Planner({ language, board, refresh, openTask, startFocus }: WorkspaceProps) {
  const en = language === "en";
  const [data, setData] = useState<PlannerData>();
  const [draft, setDraft] = useState<PlannerSettings>();
  const [minutes, setMinutes] = useState("25");
  const [preview, setPreview] = useState<Task[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(Date.now);
  const requestId = useRef(0);
  const retry = () => setReload(value => value + 1);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    window.addEventListener("focus", retry);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", retry);
    };
  }, []);

  useEffect(() => {
    const id = ++requestId.current;
    Promise.all([
      workspaceRequest<PlannerSnapshot>("GET", "/planner"),
      workspaceRequest<WorkEstimates>("GET", "/focus/estimates"),
    ]).then(([snapshot, work]) => {
      if (id !== requestId.current) return;
      setData({ snapshot, work });
      if (snapshot.privacy) setPreview([]);
      setFailed(false);
      setNow(Date.now());
    }).catch(() => {
      if (id !== requestId.current) return;
      setFailed(true);
      setPreview([]);
    });
    return () => { requestId.current++; };
  }, [board, reload]);

  if (failed) return <div className="planner" role="alert">
    {en ? "Could not load the plan." : "无法加载计划。"}
    <button className="planner-action" onClick={retry}>{en ? "Retry" : "重试"}</button>
  </div>;
  if (!data) return <p className="planner" role="status">{en ? "Loading plan…" : "正在加载计划…"}</p>;
  const { snapshot, work } = data;
  const settings = draft ?? snapshot.settings;
  const validMinutes = Number.isInteger(+minutes) && +minutes >= 1 && +minutes <= 1440;
  const plan = makePlan(board, snapshot, work, validMinutes ? +minutes : 0, now);
  const duration = (value: number) => `${value}${en ? " min" : " 分钟"}`;
  const priorities = en ? { none: "", low: "Low", medium: "Medium", high: "High" }
    : { none: "", low: "低优先级", medium: "中优先级", high: "高优先级" };

  async function save() {
    setBusy(true);
    setMessage("");
    try {
      const updated = await workspaceRequest<PlannerSnapshot>("PATCH", "/planner", settings);
      requestId.current++;
      setData({ snapshot: updated, work });
      setDraft(undefined);
      setMessage(en ? "Settings saved." : "设置已保存。");
    } catch (reason) {
      setMessage(describeError(reason, language));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    setBusy(true);
    try {
      const current = await workspaceRequest<PlannerSnapshot>("GET", "/planner");
      if (current.privacy) {
        setData({ snapshot: current, work });
        return;
      }
      const copied = await copyText(dailyReport(plan, language));
      setMessage(copied ? (en ? "Report copied." : "日报已复制。") : (en ? "Clipboard unavailable." : "无法访问剪贴板。"));
    } catch {
      setMessage(en ? "Could not verify privacy settings." : "无法确认隐私设置，未复制。");
    } finally {
      setBusy(false);
    }
  }

  function rows(items: PlanItem[], action?: "focus" | "defer") {
    return <ul className="planner-list">{items.map(({ task, deadline, minutes, manualRank, deferred, overEstimate }) => {
      const details = [
        minutes ? duration(minutes) : overEstimate ? (en ? "Re-estimate" : "需重新估时") : (en ? "No estimate" : "未估时"),
        priorities[task.priority], deadline && `${en ? "Due" : "截止"} ${deadline}`,
        manualRank && `${en ? "Order" : "排序"} ${manualRank}`,
        deferred && (en ? `Deferred ×${deferred}` : `已延期 ${deferred} 次`),
      ].filter(Boolean).join(" · ");
      return <li key={task.id}>
        <button className="planner-title" onClick={() => openTask(task)}>{task.title}<small>{details}</small></button>
        {action === "focus" && <button className="planner-action" onClick={() => startFocus(task)}>{en ? "Focus" : "专注"}</button>}
        {action === "defer" && <button className="planner-action" onClick={() => setPreview([task])}>{en ? "Review" : "预览"}</button>}
      </li>;
    })}</ul>;
  }

  return <div className="planner">
    <details className="planner-settings">
      <summary><Icon name="bell" />{en ? "Workday ends" : "下班"} {snapshot.settings.workEnd} · {snapshot.settings.enabled
        ? `${en ? "Reminder" : "提醒"} ${snapshot.settings.time}` : (en ? "Reminder off" : "未启用提醒")}</summary>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <fieldset disabled={busy}>
          <label>{en ? "Workday ends" : "下班时间"}<input type="time" required value={settings.workEnd}
            onChange={event => setDraft({ ...settings, workEnd: event.target.value })} /></label>
          <label>{en ? "Wrap-up reminder" : "收尾提醒"}<input type="checkbox" checked={settings.enabled}
            onChange={event => setDraft({ ...settings, enabled: event.target.checked })} /></label>
          <label>{en ? "Remind at" : "提醒时间"}<input type="time" required value={settings.time}
            onChange={event => setDraft({ ...settings, time: event.target.value })} /></label>
          <div className="planner-days" role="group" aria-label={en ? "Workdays" : "工作日"}>
            {weekdayLabels(language).map((label, index) => {
              const day = index + 1;
              const selected = settings.weekdays.includes(day);
              return <button key={day} type="button" aria-pressed={selected} disabled={selected && settings.weekdays.length === 1}
                onClick={() => setDraft({ ...settings, weekdays: selected ? settings.weekdays.filter(value => value !== day)
                  : [...settings.weekdays, day].sort() })}>{label}</button>;
            })}
          </div>
          <small>{board.context.timezone}{snapshot.nextAt && ` · ${en ? "Next" : "下次"} ${new Date(snapshot.nextAt).toLocaleString(language, {
            timeZone: board.context.timezone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
          })}`}</small>
          <small>{en ? "Skipped during focus, quiet hours and privacy mode." : "专注、勿扰或隐私模式期间跳过提醒。"}</small>
          <button className="planner-action" disabled={!draft}>{en ? "Save" : "保存设置"}</button>
        </fieldset>
      </form>
    </details>
    <p role="status">{snapshot.privacy ? "" : message}</p>
    {snapshot.privacy ? <p>{en ? "Privacy mode hides your plan and report." : "隐私模式下隐藏计划与日报。"}</p> : <>
      <section>
        <h3>{en ? "Before you leave" : "下班前收尾"}<span>{plan.today}</span></h3>
        <div className="planner-capacity">
          <strong>{duration(plan.workload)}</strong> {en ? "estimated" : "预计剩余"} · {duration(plan.capacity)} {en ? "available" : "可用"}
        </div>
        <progress max={Math.max(plan.workload, plan.capacity, 1)} value={plan.workload}
          aria-label={en ? "Estimated workload" : "预计工作量"} />
        {plan.excess > 0 && <p className="planner-overload">{en ? "Over capacity by" : "超出可用时间"} {duration(plan.excess)}</p>}
        {plan.unknown > 0 && <small>{en ? `${plan.unknown} missing or exhausted estimates excluded.` : `${plan.unknown} 项未估时或已用尽估时，未计入。`}</small>}
        {plan.excess > 0 && (plan.suggestions.length ? <>
          <h4>{en ? "Consider moving to tomorrow" : "建议移至明天"}</h4>
          {rows(plan.suggestions, "defer")}
          <small>{en ? `After moving: ${duration(plan.workload - plan.freed)} left.` : `调整后预计剩余 ${duration(plan.workload - plan.freed)}。`}</small>
          {plan.suggestions.length > 1 && <button className="planner-action" onClick={() => setPreview(plan.suggestions.map(item => item.task))}>
            {en ? `Review all · ${duration(plan.freed)}` : `全部预览 · 释放 ${duration(plan.freed)}`}
          </button>}
        </> : <small>{en ? "No flexible low-priority tasks to move." : "没有适合延期的低优先级任务。"}</small>)}
      </section>
      <section>
        <h3>{en ? "What fits?" : "现在做什么"}<label>{en ? "Minutes" : "可用分钟"}
          <input type="number" min="1" max="1440" step="1" value={minutes} onChange={event => setMinutes(event.target.value)} />
        </label></h3>
        {!validMinutes ? <small>{en ? "Enter 1–1440 whole minutes." : "请输入 1–1440 之间的整数。"}</small>
          : plan.recommended.length ? rows(plan.recommended, "focus")
          : <small>{en ? "No estimated task fits this time." : "暂无能在此时间内完成的已估时任务。"}</small>}
      </section>
      <section>
        <h3>{en ? "Daily report" : "工作日报"}<button className="planner-action" disabled={busy} onClick={() => void copy()}>
          {en ? "Copy Markdown" : "复制 Markdown"}
        </button></h3>
        <details><summary>{en ? "Completed today" : "今天完成"} · {plan.completed.length}</summary>
          <ul className="planner-list">{plan.completed.map(task => <li key={task.id}><Icon name="check" />
            <button className="planner-title" onClick={() => openTask(task)}>{task.title}</button></li>)}</ul>
        </details>
        <details><summary>{en ? "Remaining" : "今天剩余"} · {plan.remaining.length}</summary>{rows(plan.remaining)}</details>
        <h4>{en ? "Tomorrow’s top three" : "明日三项"}</h4>
        {plan.topThree.length ? rows(plan.topThree) : <small>{en ? "Nothing planned yet." : "暂无计划。"}</small>}
      </section>
      {preview.length > 0 && <RescheduleDialog tasks={preview} language={language} date={plan.tomorrow} disabled={busy}
        onCancel={() => setPreview([])} onConfirm={async (date, mode) => {
          setBusy(true);
          let moved = 0;
          try {
            for (const task of preview) {
              await taskCommands.reschedule(task, date, mode);
              moved++;
            }
            setMessage(en ? `Rescheduled ${moved}.` : `已改期 ${moved} 项。`);
          } catch (reason) {
            setMessage(`${en ? `${moved}/${preview.length} moved.` : `已改期 ${moved}/${preview.length} 项。`} ${describeError(reason, language)}`);
          } finally {
            setBusy(false);
            setPreview([]);
            refresh();
          }
        }} />}
    </>}
  </div>;
}
