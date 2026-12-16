import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { Task } from "@todocue/shared";
import { originLabel } from "./activityLog.js";
import { Icon } from "./icons.js";
import { TaskMetadata } from "./metadata.js";
import { motionTokens } from "./tokens.js";

/**
 * Tasks an AI assistant added while "confirm first" is on: they stay out of the lists until kept.
 * Keep joins a task to its list; Discard moves it to the Trash (restorable for 7 days).
 */
export function AgentReview({ tasks, language, today, disabled, reduced, onOpen, onKeep, onDiscard, onKeepAll }: {
  tasks: Task[];
  language: string;
  today?: string;
  disabled: boolean;
  reduced: boolean;
  onOpen: (task: Task) => void;
  onKeep: (task: Task) => void;
  onDiscard: (task: Task) => void;
  onKeepAll: () => void;
}) {
  const en = language === "en";
  const [open, setOpen] = useState(tasks.length <= 3);
  const from = new Set(tasks.map((task) => originLabel(task.origin ?? "mcp", language)));
  return (
    <section className="agent-review" aria-label={en ? "Waiting for you to keep" : "等你确认"}>
      <header>
        <span className="agent-review-icon"><Icon name="sparkle" size={13} /></span>
        <button type="button" className="agent-review-title" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <strong>{en ? `${tasks.length} added by AI, waiting for you` : `AI 新建了 ${tasks.length} 项，等你确认`}</strong>
          <span>{[...from].join(" · ")}</span>
        </button>
        <button type="button" className="agent-review-all" disabled={disabled} onClick={onKeepAll}>
          {en ? "Keep all" : "全部保留"}
        </button>
      </header>
      <AnimatePresence initial={false}>
        {open && (
          <motion.ul
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={reduced ? { duration: 0.12 } : motionTokens.expand}
          >
            {tasks.map((task) => (
              <li key={task.id}>
                <button type="button" className="agent-review-task" onClick={() => onOpen(task)}>
                  <span className="agent-review-task-title">{task.title}</span>
                  <TaskMetadata task={{ ...task, origin: null }} language={language} today={today} />
                </button>
                <div className="agent-review-actions">
                  <button type="button" className="is-keep" disabled={disabled} onClick={() => onKeep(task)}>{en ? "Keep" : "保留"}</button>
                  <button type="button" disabled={disabled} onClick={() => onDiscard(task)}>{en ? "Discard" : "不要"}</button>
                </div>
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </section>
  );
}
