import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DateTime } from "luxon";
import { rememberSnooze, snoozeChoices, snoozeHistory, snoozeLabel, snoozeTime, snoozeUnits, type SnoozeDraft, type SnoozeUnit } from "./snooze.js";
import "./snooze.css";

interface SnoozeProps {
  title: string;
  timezone: string;
  language: string;
  disabled: boolean;
  onCancel: () => void;
  onConfirm: (until: string) => void;
}

export function SnoozeDialog({ title, timezone, language, disabled, onCancel, onConfirm }: SnoozeProps) {
  const en = language === "en";
  const dialog = useRef<HTMLDialogElement>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const heading = useId();
  const feedback = useId();
  const [now, setNow] = useState(Date.now);
  const [absolute, setAbsolute] = useState(false);
  const [unit, setUnit] = useState<SnoozeUnit>("minutes");
  const [amount, setAmount] = useState("15");
  const [initial] = useState(() => DateTime.fromMillis(now, { zone: timezone }).plus({ hours: 1 }));
  const [date, setDate] = useState(initial.toISODate() ?? "");
  const [time, setTime] = useState(initial.isValid ? initial.toFormat("HH:mm") : "");
  const draft: SnoozeDraft = absolute ? { date, time } : { amount, unit };
  const result = snoozeTime(draft, timezone, now);
  const errors = {
    duration: en ? "Enter a whole number from 1 minute to 30 days." : "请输入整数，时长须在 1 分钟至 30 天之间。",
    invalid: en ? "Choose a valid date and time in this time zone." : "请选择该时区内有效的日期和时间。",
    past: en ? "Choose a future time." : "请选择未来的时间。",
  };

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    amountInput.current?.select();
    return () => modal.close();
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  function submit(choice: SnoozeDraft) {
    if (disabled) return;
    const checkedAt = Date.now();
    const checked = snoozeTime(choice, timezone, checkedAt);
    if ("until" in checked) onConfirm(checked.until);
    else setNow(checkedAt);
  }

  return <dialog ref={dialog} className="snooze-dialog" aria-labelledby={heading}
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); onCancel(); }}>
    <form noValidate onSubmit={event => { event.preventDefault(); event.stopPropagation(); submit(draft); }}>
      <div className="snooze-body">
        <h2 id={heading}>{en ? "Snooze" : "稍后提醒"}</h2>
        <p className="snooze-title" title={title}>{title}</p>
        <div className="snooze-quick" role="group" aria-label={en ? "Quick snooze" : "快捷延后"}>
          {snoozeChoices(now, timezone, language, snoozeHistory()).map(choice => <button type="button" key={choice.key} disabled={disabled}
            onClick={() => {
              if (disabled) return;
              rememberSnooze(choice.key);
              // Recomputed at the press, so a dialog left open does not snooze to a stale instant.
              const fresh = snoozeChoices(Date.now(), timezone, language).find(item => item.key === choice.key);
              onConfirm(fresh?.until ?? choice.until);
            }}>
            {choice.label}<small>{choice.at}</small>
          </button>)}
        </div>
        <fieldset disabled={disabled} aria-describedby={feedback}>
          <legend>{en ? "Custom time" : "自定义时间"}</legend>
          <div className="snooze-mode">
            <label><input type="radio" name="snooze-mode" checked={!absolute} onChange={() => setAbsolute(false)} />
              {en ? "Duration" : "延后时长"}</label>
            <label><input type="radio" name="snooze-mode" checked={absolute} onChange={() => setAbsolute(true)} />
              {en ? "Date & time" : "指定日期和时间"}</label>
          </div>
          <div className="snooze-fields">
            {absolute ? <>
              <input type="date" required aria-label={en ? "Reminder date" : "提醒日期"} value={date}
                min={DateTime.fromMillis(now, { zone: timezone }).toISODate() ?? undefined} max="9999-12-31"
                onChange={event => setDate(event.target.value)} />
              <input type="time" required aria-label={en ? "Reminder time" : "提醒时间"} value={time}
                onChange={event => setTime(event.target.value)} />
            </> : <>
              <input type="number" required inputMode="numeric" min={1} max={43200 / snoozeUnits[unit]} step={1}
                ref={amountInput} aria-label={en ? "Duration" : "延后时长"} value={amount}
                onChange={event => setAmount(event.target.value)} />
              <select aria-label={en ? "Unit" : "时长单位"} value={unit} onChange={event => setUnit(event.target.value as SnoozeUnit)}>
                <option value="minutes">{en ? "Minutes" : "分钟"}</option>
                <option value="hours">{en ? "Hours" : "小时"}</option>
                <option value="days">{en ? "Days (24 h)" : "天（24 小时）"}</option>
              </select>
            </>}
          </div>
        </fieldset>
        <div id={feedback} className="snooze-preview">
          {"error" in result ? <><p role="alert">{errors[result.error]}</p>{timezone}</>
            : <time dateTime={result.until}>{snoozeLabel(result.until, timezone)}</time>}
        </div>
        <p className="snooze-hint">{en ? "Only the reminder changes. Plan and deadline stay the same." : "仅调整提醒，不改动计划和截止时间。"}</p>
      </div>
      <div className="snooze-actions">
        <button type="button" onClick={onCancel}>{en ? "Cancel" : "取消"}</button>
        <button type="submit" disabled={disabled || "error" in result}>{en ? "Snooze" : "确认延后"}</button>
      </div>
    </form>
  </dialog>;
}
