import { useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { motionTokens } from "./tokens.js";
import { useReducedMotion } from "./useReducedMotion.js";

/**
 * A number that rolls to its new value: up when it grows, down when it shrinks, the old value
 * leaving the way the new one came. Width follows the digits without jumping (tabular figures).
 */
export function RollingNumber({ value, className }: { value: number; className?: string }) {
  const reduced = useReducedMotion();
  const previous = useRef(value);
  const direction = value >= previous.current ? 1 : -1;
  previous.current = value;
  // Screen readers get one steady value; the two digits crossing during a roll are decoration.
  return (
    <span className={`rolling-number ${className ?? ""}`}>
      <span className="sr-only">{value}</span>
      <span className="rolling-digits" aria-hidden="true">
      <AnimatePresence initial={false} mode="popLayout" custom={direction}>
        <motion.span
          key={value}
          custom={direction}
          variants={{
            enter: (d: number) => ({ y: reduced ? 0 : `${70 * d}%`, opacity: 0 }),
            center: { y: 0, opacity: 1 },
            leave: (d: number) => ({ y: reduced ? 0 : `${-70 * d}%`, opacity: 0 }),
          }}
          initial="enter"
          animate="center"
          exit="leave"
          transition={reduced ? { duration: 0.1 } : motionTokens.snap}
        >
          {value}
        </motion.span>
      </AnimatePresence>
      </span>
    </span>
  );
}
