import type { ReactNode } from "react";
import { motion, useIsPresent } from "motion/react";
import { platform } from "./bridge.js";
import { QUICK_LOOK_MAX_HEIGHT, STACK_MAX_HEIGHT } from "./model.js";
import { motionTokens } from "./tokens.js";

/**
 * Exiting controls must leave the focus/AX tree before the native shell clips them. The stack
 * drops in from the top edge; the quick look settles in just behind the growing shell and
 * pulls back (scale and offset) before it leaves.
 */
export function NotchSurface({ children, mode, bandHeight, reduced, onPin, onSecondaryPress, onPlainPress }: {
  children: ReactNode;
  mode: "stack" | "quick";
  bandHeight: number;
  reduced: boolean;
  onPin: (target: EventTarget) => void;
  /** A secondary press: the menu will pin, and remembers what the pin was before this press. */
  onSecondaryPress: () => void;
  /** Any other press or key: whatever a secondary press remembered no longer applies. */
  onPlainPress: () => void;
}) {
  const present = useIsPresent();
  const initial = reduced
    ? { opacity: 0 }
    : mode === "stack"
      ? { opacity: 0, y: -28, scale: 1 }
      : { opacity: 0, scale: 0.97, y: -8 };
  const exit = reduced
    ? { opacity: 0, transition: { duration: 0.12 } }
    : mode === "stack"
      ? { opacity: 0, y: -14, scale: 0.98, transition: { duration: 0.14, ease: "easeIn" as const } }
      : { opacity: 0, scale: 0.97, y: -8, transition: { duration: 0.12, delay: 0 } };
  return <motion.section
    className="notch-content"
    inert={!present}
    aria-hidden={!present}
    style={{ maxHeight: (mode === "stack" ? STACK_MAX_HEIGHT : QUICK_LOOK_MAX_HEIGHT) - bandHeight, transformOrigin: "top center", pointerEvents: present ? "auto" : "none" }}
    onPointerDownCapture={(event) => {
      // A secondary press opens the context menu, which pins the quick look only while it is up.
      const secondary = event.button === 2 || (platform === "macos" && event.ctrlKey);
      if (!present) return;
      if (secondary) onSecondaryPress();
      else {
        // A touch press may turn into a long press (a menu); a mouse press is just a press.
        if (event.pointerType === "touch" || event.pointerType === "pen") onSecondaryPress();
        else onPlainPress();
        onPin(event.target);
      }
    }}
    onKeyDownCapture={() => { if (present) onPlainPress(); }}
    onFocusCapture={(event) => { if (present) onPin(event.target); }}
    initial={initial}
    animate={{ opacity: 1, scale: 1, y: 0 }}
    exit={exit}
    transition={{ ...(reduced ? { duration: 0.12 } : motionTokens.settle), delay: reduced ? 0 : 0.06 }}
  >{children}</motion.section>;
}
