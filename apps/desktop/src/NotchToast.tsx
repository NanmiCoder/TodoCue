import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { motionTokens } from "./tokens.js";
import type { UndoAction } from "./toast.js";

export interface NotchToast {
  id: number;
  message: string;
  undo?: UndoAction;
}

/** The quick look's one feedback line: 4 s, or 10 s while it offers an undo. */
export function useNotchToast() {
  const [toast, setToast] = useState<NotchToast | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function show(next: Omit<NotchToast, "id">) {
    clearTimeout(timer.current);
    const id = Date.now();
    setToast({ ...next, id });
    timer.current = setTimeout(
      () => setToast((current) => (current?.id === id ? null : current)),
      next.undo ? 10000 : 4000,
    );
  }
  /** Taken back for its undo: the timer goes with it. */
  function take() {
    clearTimeout(timer.current);
    setToast(null);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  return { toast, show, take, dismiss: () => setToast(null) };
}

/** The slot above the quick look's header; the header steps back while a toast covers it. */
export function NotchToastSlot({ toast, language, online, reduced, onUndo, onDismiss }: {
  toast: NotchToast | null;
  language: string;
  online: boolean;
  reduced: boolean;
  onUndo: (action: UndoAction) => void;
  onDismiss: () => void;
}) {
  const t = translate(language);
  return (
    <div className="notch-toast-slot">
    <AnimatePresence initial={false}>
      {toast && (
        <motion.div
          key={toast.id}
          className="notch-toast"
          role="status"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: -14 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, transition: { duration: 0.12 } }}
          transition={reduced ? { duration: 0.12 } : motionTokens.snap}
        >
          <Icon name="check" size={14} />
          <span>{toast.message}</span>
          {toast.undo && (
            <button onClick={() => onUndo(toast.undo!)} disabled={!online}>
              {t("undo")}
            </button>
          )}
          <button className="notch-toast-close" onClick={onDismiss} aria-label={t("dismiss")}>
            <Icon name="close" size={10} />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
    </div>
  );
}
