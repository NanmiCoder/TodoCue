import { useEffect } from "react";
import { motion } from "motion/react";
import { motionTokens } from "./tokens.js";

/**
 * The moment the last task of the day is done: a tick draws itself in an orange disc, one line,
 * then it leaves on its own. Once, quietly; no points, no streaks.
 */
export function DayClear({ completed, language, reduced, onDone }: { completed: number; language: string; reduced: boolean; onDone: () => void }) {
  const en = language === "en";
  useEffect(() => {
    const timer = setTimeout(onDone, 2600);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <motion.div
      className="day-clear"
      role="status"
      initial={{ opacity: 0, scale: reduced ? 1 : 0.92, y: reduced ? 0 : 8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.96 }}
      transition={reduced ? { duration: 0.12 } : motionTokens.settle}
      onPointerDown={onDone}
    >
      <svg viewBox="0 0 48 48" aria-hidden="true">
        <motion.circle cx="24" cy="24" r="21" initial={{ scale: reduced ? 1 : 0.6 }} animate={{ scale: 1 }} transition={reduced ? { duration: 0 } : motionTokens.pop} />
        <motion.path d="M15 24.5l6 6 12-13" initial={{ pathLength: reduced ? 1 : 0 }} animate={{ pathLength: 1 }}
          transition={reduced ? { duration: 0 } : { duration: 0.42, delay: 0.18, ease: [0.2, 0.8, 0.2, 1] }} />
      </svg>
      <strong>{en ? "Today is clear" : "今天清空了"}</strong>
      <span>{en ? `${completed} done. Take a breath.` : `完成了 ${completed} 件，歇一会儿吧。`}</span>
    </motion.div>
  );
}
