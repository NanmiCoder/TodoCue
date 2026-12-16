import { AnimatePresence } from "motion/react";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import type { Cue } from "./model.js";
import { CueCard } from "./NotchCue.js";

/** What a cue's buttons do; shared by the stack and the quick look's "waiting for you" list. */
export interface CueHandlers {
  now: number;
  online: boolean;
  busyKeys: Set<string>;
  arrivedAt: (cue: Cue) => number;
  onOpen: (cue: Cue) => void;
  onAnswer: (cue: Cue, action: "complete" | "snooze" | "pause_today") => void;
}

/**
 * The reminder stack under the band: a header once there is more than one, the resting cues (the
 * featured one as a card), and a row for the ones folded out of sight.
 */
export function NotchStack({ cues, stackCues, featuredKey, featured, deferredCount, language, handlers, onOpenQuickLook, onFold }: {
  cues: Cue[];
  stackCues: Cue[];
  featuredKey: string | null;
  featured: boolean;
  deferredCount: number;
  language: string;
  handlers: CueHandlers;
  onOpenQuickLook: () => void;
  onFold: () => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  const folding = cues.length - stackCues.length;
  const { now, online, busyKeys, arrivedAt, onOpen, onAnswer } = handlers;
  return (
    <>
      {cues.length > 1 && (
        <div className="notch-stack-header">
          <strong>{p.stackWaiting(cues.length)}</strong>
          {deferredCount > 0 && (
            <span className="notch-deferred">{p.deferredNew(deferredCount)}</span>
          )}
          <span className="notch-stack-spacer" />
          <button
            className="notch-today-link"
            onClick={onOpenQuickLook}
            aria-label={t("openQuickLook")}
          >
            {t("notchToday")} <Icon name="chevron" size={8} />
          </button>
          <button
            className="icon-button"
            onClick={onFold}
            title={t("foldTitle")}
            aria-label={t("foldLabel")}
          >
            <Icon name="close" size={10} />
          </button>
        </div>
      )}
      <AnimatePresence initial={false}>
        {stackCues.map((cue) => (
          <CueCard
            key={cue.key}
            cue={cue}
            featured={featured && cue.key === featuredKey}
            language={language}
            now={now}
            arrivedAt={arrivedAt(cue)}
            disabled={!online || busyKeys.has(cue.key)}
            completing={busyKeys.has(cue.key)}
            onOpen={() => onOpen(cue)}
            onAnswer={(action) => onAnswer(cue, action)}
            onFold={onFold}
          />
        ))}
      </AnimatePresence>
      {folding > 0 && (
        <button
          className="notch-fold-row"
          onClick={onOpenQuickLook}
          aria-label={p.moreRemindersLabel(folding)}
        >
          {p.moreRemindersText(folding)} <Icon name="chevron" size={9} />
        </button>
      )}
    </>
  );
}
