import { AnimatePresence, motion } from "motion/react";
import type { CaptureChip } from "./captureParser.js";
import { Icon } from "./icons.js";
import { motionTokens } from "./tokens.js";

const icons = { when: "calendar", remind: "bell", priority: "flag", project: "folder", estimate: "clock" } as const;

/**
 * What the line is read as, one chip per part. Chips arrive as the words that make them are typed
 * (a small rise, staggered), and leave the same way; the row never jumps.
 */
export function CaptureChips({ chips, reduced, label, removeLabel, removeTitle, hint, onRemove }: {
  chips: CaptureChip[];
  reduced: boolean;
  label: string;
  removeLabel: (chip: CaptureChip) => string;
  removeTitle: string;
  hint?: string;
  onRemove: (chip: CaptureChip) => void;
}) {
  return (
    <motion.div className="quick-chips" role="group" aria-label={label} layout={!reduced} transition={motionTokens.snap}>
      <AnimatePresence initial={false} mode="popLayout">
        {chips.map((chip, index) => (
          <motion.span
            key={chip.key}
            layout={!reduced}
            className={`quick-chip is-${chip.key}`}
            initial={{ opacity: 0, y: reduced ? 0 : 5, scale: reduced ? 1 : 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: reduced ? 1 : 0.9, transition: { duration: 0.1 } }}
            transition={reduced ? { duration: 0.1 } : { ...motionTokens.snap, delay: index * 0.03 }}
          >
            <Icon name={icons[chip.key]} size={11} />
            <AnimatePresence initial={false} mode="popLayout">
              <motion.span key={chip.label} initial={{ opacity: 0, y: reduced ? 0 : 4 }} animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: reduced ? 0 : -4 }} transition={reduced ? { duration: 0.08 } : motionTokens.snap}>
                {chip.label}
              </motion.span>
            </AnimatePresence>
            {chip.tokens.some(Boolean) && (
              <button type="button" aria-label={removeLabel(chip)} title={removeTitle} onClick={() => onRemove(chip)}>
                <Icon name="close" size={9} />
              </button>
            )}
          </motion.span>
        ))}
      </AnimatePresence>
      {hint && <motion.span layout={!reduced} className="quick-chips-hint">{hint}</motion.span>}
    </motion.div>
  );
}
