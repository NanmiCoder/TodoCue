import { useEffect, useState } from "react";
import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { Icon } from "./icons.js";
import { platform } from "./platform.js";

const KEY = "todocue.onboarding";
type Step = 1 | 2 | 3;

/** First run only: no task has ever been made here and the guide was never finished or skipped. */
export function welcomeDue(board: Board | null, storage: Pick<Storage, "getItem"> = localStorage): boolean {
  if (!board || storage.getItem(KEY) === "done") return false;
  return storage.getItem(KEY) !== null || (board.all.length === 0 && board.today.completed.length === 0);
}

/**
 * Three steps that run the whole loop once instead of explaining it: write a task, give it a
 * reminder a minute from now, watch it arrive. Skippable at every step.
 */
export function Welcome({ board, language, disabled, onFocusInput, onRemind, onFinish }: {
  board: Board;
  language: string;
  disabled: boolean;
  onFocusInput: () => void;
  /** Set the task's reminder to the given instant. */
  onRemind: (task: Task, at: string) => Promise<unknown>;
  onFinish: () => void;
}) {
  const en = language === "en";
  const [step, setStep] = useState<Step>(() => (Number(localStorage.getItem(KEY)) as Step) || 1);
  const [remindAt, setRemindAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const first = board.all[0];
  useEffect(() => { localStorage.setItem(KEY, String(step)); }, [step]);
  useEffect(() => { if (step === 1 && first) setStep(2); }, [step, first]);
  useEffect(() => {
    if (step !== 3) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [step]);
  const finish = () => { localStorage.setItem(KEY, "done"); onFinish(); };
  const where = platform === "windows" ? (en ? "the edge bar" : "屏幕边上的浮条") : (en ? "the notch" : "屏幕顶部的刘海");
  const left = remindAt ? Math.max(0, Math.ceil((remindAt - now) / 1000)) : 60;
  const steps: [string, string][] = [
    [en ? "Write one thing" : "记一件事", en ? "Type something you mean to do today in the field above and press Enter." : "在上面的输入框写一件今天要做的事，按回车。"],
    [en ? "Give it a reminder" : "设一个提醒", en ? `“${first?.title ?? ""}” — remind you in a minute?` : `给「${first?.title ?? ""}」设一个 1 分钟后的提醒？`],
    [en ? "Watch it arrive" : "看它出现", left > 0
      ? en ? `In ${left} s it slides out of ${where}, with a system notification.` : `${left} 秒后，它会从${where}里弹出来，同时发一条系统通知。`
      : en ? `It is out — handle it right there: done, later, or open it.` : "到了！在弹出的地方就能处理：完成、稍后，或点开看详情。"],
  ];
  return (
    <section className="welcome" aria-label={en ? "Getting started" : "上手引导"}>
      <header>
        <strong>{en ? "Three steps, one minute" : "三步，一分钟上手"}</strong>
        <button type="button" className="welcome-skip" onClick={finish}>{en ? "Skip" : "跳过"}</button>
      </header>
      <ol>
        {steps.map(([title, body], index) => {
          const n = (index + 1) as Step;
          const state = n < step ? "done" : n === step ? "now" : "later";
          return (
            <li key={n} className={`is-${state}`}>
              <span className="welcome-dot">{state === "done" ? <Icon name="check" size={11} /> : n}</span>
              <div>
                <strong>{title}</strong>
                {state === "now" && <p>{body}</p>}
                {state === "now" && n === 1 && <button type="button" className="welcome-action" onClick={onFocusInput}>{en ? "Start typing" : "开始输入"}</button>}
                {state === "now" && n === 2 && first && (
                  <button type="button" className="welcome-action" disabled={disabled} onClick={() => {
                    const at = Date.now() + 60_000;
                    void onRemind(first, new Date(at).toISOString()).then(() => { setRemindAt(at); setStep(3); });
                  }}>{en ? "Remind me in 1 min" : "帮我设好"}</button>
                )}
                {state === "now" && n === 3 && <button type="button" className="welcome-action" onClick={finish}>{en ? "Got it" : "好的"}</button>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
