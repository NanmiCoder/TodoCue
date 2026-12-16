import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Task } from "@todocue/shared";
import { clockTime, dateOf, previewReschedule, type RescheduleMode } from "./dates.js";
import { describeError } from "./errors.js";
import { readRescheduleMode, rememberRescheduleMode } from "./reschedulePreference.js";
import "./reschedule.css";

interface RescheduleProps {
  tasks: readonly Task[];
  date: string;
  language: string;
  disabled?: boolean;
  dateLocked?: boolean;
  onCancel: () => void;
  onConfirm: (date: string, mode: RescheduleMode) => void | Promise<unknown>;
}

export function RescheduleDialog({ tasks, date, language, disabled, dateLocked, onCancel, onConfirm }: RescheduleProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [target, setTarget] = useState(date);
  const [mode, setMode] = useState(readRescheduleMode);
  const [checkedAt, setCheckedAt] = useState(Date.now);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const en = language === "en";
  const single = tasks.length === 1 ? tasks[0] : undefined;
  const options: [RescheduleMode, string][] = [
    ["plan", en ? "Plan only" : "仅调整计划"],
    ["reminder", en ? "Plan and reminder" : "计划和提醒"],
    ["all", en ? "Plan, reminder and deadline" : "计划、提醒和截止"],
  ];
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  const previews = useMemo(() => {
    try {
      return tasks.map(task => previewReschedule(task, target, mode, checkedAt));
    } catch {
      return [];
    }
  }, [tasks, target, mode, checkedAt]);
  const changed = previews.some(({ patch }, index) => {
    const task = tasks[index]!;
    return task.scheduledDate !== patch.scheduledDate || task.scheduledAt !== patch.scheduledAt;
  });
  const invalid = !previews.length || tasks.some(task => task.status !== "todo");
  const warnings: string[] = [];
  if (invalid) warnings.push(en ? "Check the date, time zone and task status." : "请检查日期、时区和任务状态。");
  else if (!changed) warnings.push(en ? "Choose a different date." : "请选择其他日期。");
  const conflicts = previews.filter(item => item.pastDeadline || item.reminderPastDeadline).length;
  const expired = previews.filter(item => item.expiredReminder).length;
  if (conflicts) warnings.push(en ? `Plan or reminder after deadline: ${conflicts} ${conflicts === 1 ? "task" : "tasks"}.` : `${conflicts} 项任务的计划或提醒晚于截止时间。`);
  if (expired) warnings.push(en ? `${expired} ${expired === 1 ? "reminder" : "reminders"} would be in the past and will be cleared.` : `${expired} 个提醒改期后已过期，将被清除。`);
  if (previews.some(({ patch }, index) => patch.reminderAt && Date.parse(tasks[index]!.reminderAt!) <= checkedAt))
    warnings.push(en ? "Undo won’t restore expired reminders." : "撤销不会恢复已经过期的原提醒。");
  if (previews.some(item => item.adjustedTime))
    warnings.push(en ? "Clock change: skipped times move forward; repeated times use the first occurrence." : "遇到时钟切换：不存在的时间向后顺延，重复时间取第一次。");
  const blocked = disabled || submitting || invalid || !changed;
  const preview = previews[0]?.patch;
  const format = (instant?: string | null, day?: string | null) => instant && single
    ? `${dateOf(instant, single.timezone)} ${clockTime(instant, single.timezone, language)}`
    : day ?? "—";
  async function submit() {
    if (blocked) return;
    const now = Date.now();
    if (previews.some(({ patch }) => patch.reminderAt && Date.parse(patch.reminderAt) <= now)) {
      setCheckedAt(now);
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      rememberRescheduleMode(mode);
      await onConfirm(target, mode);
    } catch (reason) {
      setError(describeError(reason, language));
    } finally {
      setSubmitting(false);
    }
  }
  return (
    <dialog ref={dialog} className="reschedule-dialog" aria-labelledby={heading}
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!submitting) onCancel(); }}>
      <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void submit(); }}>
        <h2 id={heading}>{en ? "Reschedule" : "改期"}</h2>
        <p className="reschedule-title">{single?.title ?? (en ? `${tasks.length} tasks` : `${tasks.length} 项任务`)}</p>
        <label className="reschedule-date">
          {en ? "New plan date" : "新计划日期"}
          {dateLocked ? <strong>{target}</strong> : <input type="date" required max="9999-12-31" value={target} disabled={submitting}
            onChange={event => { setTarget(event.target.value); setCheckedAt(Date.now()); setError(""); }} />}
        </label>
        <fieldset disabled={submitting}>
          <legend>{en ? "Move together" : "同步调整"}</legend>
          {options.map(([value, label]) => (
            <label key={value}>
              <input type="radio" name="mode" value={value} checked={mode === value}
                onChange={() => { setMode(value); setCheckedAt(Date.now()); setError(""); }} />
              {label}
            </label>
          ))}
        </fieldset>
        <div aria-live="polite" className="reschedule-preview">
          {single && preview ? <>
            <span>{single.timezone}</span>
            <dl>
              <dt>{en ? "Plan" : "计划"}</dt><dd>{format(preview.scheduledAt, preview.scheduledDate)}</dd>
              <dt>{en ? "Reminder" : "提醒"}</dt><dd>{format(preview.reminderAt === undefined ? single.reminderAt : preview.reminderAt)}</dd>
              <dt>{en ? "Deadline" : "截止"}</dt><dd>{format(preview.dueAt ?? single.dueAt, preview.dueDate ?? single.dueDate)}</dd>
            </dl>
          </> : !invalid && <p>{en ? "Existing dates move by calendar days in each task’s time zone." : "各任务按自己的时区和日历天数平移已有时间。"}</p>}
          {warnings.map(warning => <p key={warning} className="reschedule-warning">{warning}</p>)}
          {error && <p role="alert" className="reschedule-warning">{error}</p>}
        </div>
        <div className="reschedule-actions">
          <button type="button" disabled={submitting} onClick={onCancel}>{en ? "Cancel" : "取消"}</button>
          <button type="submit" className="pill" disabled={blocked}>
            {warnings.length && changed ? (en ? "Move anyway" : "仍要改期") : (en ? "Reschedule" : "确认改期")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
