import { forwardRef, useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useMotionValue, useTransform } from "motion/react";
import type { Task } from "@todocue/shared";
import { dayLabel, instantLabel, taskOverdue } from "./dates.js";
import { Icon } from "./icons.js";
import { motionTokens } from "./tokens.js";
import { TRIAGE_CHOICES, triageLabel, type TriageChoice } from "./triage.js";

/**
 * Left-over tasks, one card at a time: today, tomorrow, next week or won't do (keys 1–4, → to
 * skip, Esc to stop). Each choice is written at once; the card leaves towards its answer.
 */
export function TriageDeck({ tasks, today, language, reduced, title, onChoose, onClose }: {
  tasks: Task[];
  today: string;
  language: string;
  reduced: boolean;
  title: string;
  /** Write the choice; resolves false when it failed (the card then stays). */
  onChoose: (task: Task, choice: TriageChoice) => Promise<boolean>;
  onClose: (handled: number) => void;
}) {
  const en = language === "en";
  const [index, setIndex] = useState(0);
  const [handled, setHandled] = useState(0);
  const [busy, setBusy] = useState(false);
  const [exit, setExit] = useState<TriageChoice | "skip">("skip");
  const task = tasks[index];
  const state = useRef({ index, busy, handled });
  state.current = { index, busy, handled };

  const choose = async (choice: TriageChoice | "skip") => {
    const current = tasks[state.current.index];
    if (!current || state.current.busy) return;
    setExit(choice);
    if (choice !== "skip") {
      setBusy(true);
      const ok = await onChoose(current, choice);
      setBusy(false);
      if (!ok) return;
      setHandled((value) => value + 1);
    }
    setIndex((value) => value + 1);
  };

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ([event.metaKey, event.ctrlKey, event.altKey].some(Boolean)) return;
      const number = Number(event.key);
      let action: TriageChoice | "skip" | "close" | null = null;
      if (number >= 1 && number <= 4) action = TRIAGE_CHOICES[number - 1]!;
      else if (event.key === "ArrowRight") action = "skip";
      else if (event.key === "Escape" || (event.key === "Enter" && state.current.index >= tasks.length)) action = "close";
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (action === "close") onClose(state.current.handled);
      else void choose(action);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });

  const exitX = exit === "drop" ? -60 : exit === "skip" ? 0 : 60;
  const done = index >= tasks.length;
  const when = (t: Task) => {
    const plan = t.scheduledAt ? instantLabel(t.scheduledAt, t.timezone, language, today)
      : t.scheduledDate ? dayLabel(t.scheduledDate, language, today) : null;
    const due = t.dueAt ? instantLabel(t.dueAt, t.timezone, language, today)
      : t.dueDate ? dayLabel(t.dueDate, language, today) : null;
    return [plan && (en ? `Planned ${plan}` : `原计划 ${plan}`), due && (en ? `Due ${due}` : `截止 ${due}`)].filter(Boolean).join(" · ");
  };

  return (
    <motion.div
      className="triage-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(handled); }}
    >
      <div className="triage" role="dialog" aria-modal="true" aria-label={title}>
        <header className="triage-head">
          <strong>{title}</strong>
          <span className="triage-progress">{Math.min(index + 1, tasks.length)} / {tasks.length}</span>
          <button type="button" className="icon-button" aria-label={en ? "Close" : "关闭"} onClick={() => onClose(handled)}>
            <Icon name="close" size={12} />
          </button>
        </header>
        <div className="triage-bar" aria-hidden="true"><i style={{ width: `${(index / Math.max(1, tasks.length)) * 100}%` }} /></div>
        <div className="triage-stage">
          <AnimatePresence initial={false} mode="popLayout">
            {done ? (
              <motion.div key="done" className="triage-card triage-done"
                initial={{ opacity: 0, scale: reduced ? 1 : 0.96 }} animate={{ opacity: 1, scale: 1 }} transition={reduced ? { duration: 0.12 } : motionTokens.settle}>
                <span className="orange-disc"><Icon name="check" size={16} /></span>
                <strong>{en ? "All sorted" : "都处理好了"}</strong>
                <p>{en ? `${handled} of ${tasks.length} moved or dropped.` : `处理了 ${handled} / ${tasks.length} 项。`}</p>
                <button type="button" className="pill" onClick={() => onClose(handled)}>{en ? "Done" : "完成"}</button>
              </motion.div>
            ) : task && (
              <SwipeCard
                key={task.id}
                reduced={reduced}
                exitX={exitX}
                disabled={busy}
                labels={[triageLabel("drop", language), triageLabel("today", language)]}
                onSwipe={(side) => void choose(side === "right" ? "today" : "drop")}
              >
                {taskOverdue(task, today) && <span className="triage-tag">{en ? "Overdue" : "已逾期"}</span>}
                <h3>{task.title}</h3>
                <p className="triage-when">{when(task) || (en ? "No date" : "没有日期")}</p>
                {task.project && <p className="triage-project">{task.project}</p>}
              </SwipeCard>
            )}
          </AnimatePresence>
        </div>
        {!done && (
          <div className="triage-actions">
            {TRIAGE_CHOICES.map((choice, n) => (
              <button key={choice} type="button" className={`triage-choice is-${choice}`} disabled={busy} onClick={() => void choose(choice)}>
                <kbd>{n + 1}</kbd>{triageLabel(choice, language)}
              </button>
            ))}
            <button type="button" className="triage-skip" disabled={busy} onClick={() => void choose("skip")}>
              {en ? "Skip" : "跳过"} <kbd>→</kbd>
            </button>
          </div>
        )}
      </div>
    </motion.div>
  );
}

/** A card that can be flicked: right for today, left for won't do; short drags spring back. */
const SwipeCard = forwardRef<HTMLDivElement, {
  children: ReactNode;
  reduced: boolean;
  exitX: number;
  disabled: boolean;
  labels: [string, string];
  onSwipe: (side: "left" | "right") => void;
}>(function SwipeCard({ children, reduced, exitX, disabled, labels, onSwipe }, ref) {
  const x = useMotionValue(0);
  const rotate = useTransform(x, [-220, 220], [-7, 7]);
  const right = useTransform(x, [20, 110], [0, 1]);
  const left = useTransform(x, [-110, -20], [1, 0]);
  return (
    <motion.div
      ref={ref}
      className="triage-card is-swipeable"
      style={{ x, rotate: reduced ? 0 : rotate }}
      drag={disabled ? false : "x"}
      dragSnapToOrigin
      dragElastic={0.85}
      dragTransition={{ bounceStiffness: 420, bounceDamping: 32 }}
      onDragEnd={(_, info) => {
        if (info.offset.x > 100 || info.velocity.x > 600) onSwipe("right");
        else if (info.offset.x < -100 || info.velocity.x < -600) onSwipe("left");
      }}
      initial={{ opacity: 0, y: reduced ? 0 : 14 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, x: reduced ? 0 : exitX * 4, transition: reduced ? { duration: 0.1 } : { duration: 0.22, ease: [0.4, 0, 1, 1] } }}
      transition={reduced ? { duration: 0.12 } : motionTokens.snap}
    >
      <motion.span className="triage-hint is-right" style={{ opacity: right }}>{labels[1]}</motion.span>
      <motion.span className="triage-hint is-left" style={{ opacity: left }}>{labels[0]}</motion.span>
      {children}
    </motion.div>
  );
});
