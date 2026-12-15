import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { Mark, Numeral } from "./components.js";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { cueMeta, cuePose, rippleProgress, type Cue } from "./model.js";
import { OVERDUE_WARN_MINUTES, overdueMinutes } from "./periodic.js";
import { motionTokens } from "./tokens.js";
import { useReducedMotion } from "./useReducedMotion.js";

/** A count on the band; past 99 it reads "99+" (the exact number stays for screen readers). */
export function NotchCount({ value }: { value: number }) {
  return value > 99
    ? <span className="notch-overflow-count"><span aria-hidden="true">99+</span><span className="sr-only">{value}</span></span>
    : <Numeral value={value} />;
}

/** The Cue disc: two rings leave it as the reminder lands, then the mark hops once and rests. */
function CueDisc({ arrivedAt, size, reduced }: { arrivedAt: number; size: number; reduced: boolean }) {
  const [elapsed, setElapsed] = useState(() => (Date.now() - arrivedAt) / 1000);
  useEffect(() => {
    if (reduced) { setElapsed(10); return; }
    let frame = 0;
    const tick = () => {
      const seconds = (Date.now() - arrivedAt) / 1000;
      setElapsed(seconds);
      if (seconds < 1.6) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [arrivedAt, reduced]);
  const pose = cuePose(elapsed, reduced);
  const rings = [0, 1].map((ring) => rippleProgress(elapsed - ring * 0.32, reduced));
  return (
    <span className="cue-disc" style={{ width: size + 2, height: size + 2 }} aria-hidden="true">
      {rings.map((p, index) => (
        <span
          key={index}
          className="cue-ring"
          style={{
            width: size,
            height: size,
            transform: `scale(${1 + 0.55 * p})`,
            opacity: p > 0 && p < 1 ? 0.55 * (1 - p) : 0,
          }}
        />
      ))}
      <span className="cue-disc-fill" style={{ width: size, height: size }}>
        <span
          className="cue-mark"
          style={{
            transform: `translateY(${pose.offsetY}px) rotate(${pose.rotation}deg) scale(${pose.scaleX * 1.1}, ${pose.scaleY * 1.1})`,
          }}
        >
          <Mark />
        </span>
      </span>
    </span>
  );
}

export function CueCard({
  cue,
  featured,
  language,
  now,
  arrivedAt,
  disabled,
  completing,
  onOpen,
  onAnswer,
  onFold,
}: {
  cue: Cue;
  featured: boolean;
  language: string;
  now: number;
  arrivedAt: number;
  disabled: boolean;
  completing: boolean;
  onOpen: () => void;
  onAnswer: (action: "complete" | "snooze" | "pause_today") => void;
  onFold: () => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  const reduced = useReducedMotion();
  const meta = cueMeta(cue, now, language);
  const periodic = !!cue.periodic;
  // A habit cue left unanswered for a while turns warm so it reads as "overdue", not as wallpaper.
  const metaClass = `cue-meta ${cue.periodic && overdueMinutes(cue.periodic, now) >= OVERDUE_WARN_MINUTES ? "is-late" : ""}`;
  const repeat = cue.repeats > 1 && (
    <span className="cue-repeat" aria-label={p.unansweredRepeats(cue.repeats)}>×{cue.repeats}</span>
  );
  const more = periodic && (
    <button
      className="icon-button cue-more"
      onClick={() => onAnswer("pause_today")}
      disabled={disabled}
      title={t("pause")}
      aria-label={t("pause")}
    >
      <Icon name="more" size={14} />
    </button>
  );
  return (
    <motion.article
      layout={!reduced}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: -16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.12 } }}
      transition={reduced ? { duration: 0.12 } : motionTokens.list}
      className={`cue-item ${featured ? "cue-card" : "cue-row"} ${completing ? "completing" : ""}`}
      data-cue-id={cue.id}
      role="group"
      aria-label={p.cueReminder(cue.title)}
    >
      {featured ? (
        <>
          <div className="cue-card-head">
            <CueDisc arrivedAt={arrivedAt} size={46} reduced={!!reduced} />
            <div className="cue-card-text">
              <div className="cue-card-kicker">
                <span>{t("cueKicker")}</span>
                {cue.late && <em>{t("cueLate")}</em>}
                {repeat}
              </div>
              <button className="cue-title" onClick={onOpen} aria-label={p.openCue(cue.title)}>
                {cue.title}
              </button>
              <p className={metaClass}>{meta}</p>
            </div>
            <button
              className="icon-button cue-fold"
              onClick={onFold}
              title={t("foldTitle")}
              aria-label={t("foldLabel")}
            >
              <Icon name="close" size={11} />
            </button>
          </div>
          <div className="cue-actions">
            <button className="pill" onClick={() => onAnswer("complete")} disabled={disabled} aria-label={t("completeReminder")}>
              <span className="orange-disc"><Icon name="check" /></span>
              {periodic ? t("doneThisTime") : t("done")}
            </button>
            <button className="pill secondary" onClick={() => onAnswer("snooze")} disabled={disabled} aria-label={t("snoozeCue")}>
              <span className="quiet-disc"><Icon name="snooze" size={10} /></span>
              {t("snooze")}
            </button>
            {more}
            <span className="cue-actions-end">
              {completing ? <span className="quick-saving" role="status" /> : "TodoCue"}
            </span>
          </div>
        </>
      ) : (
        <div className="cue-row-line">
          <span className={`cue-glyph ${periodic ? "is-periodic" : ""}`} aria-hidden="true">
            {periodic ? <Mark /> : <Icon name="clock" size={13} />}
          </span>
          <button className="cue-title" onClick={onOpen} aria-label={p.openCue(cue.title)}>
            <strong>{cue.title}</strong>
            <span className={metaClass}>{meta}</span>
          </button>
          {repeat}
          {more}
          {completing ? (
            <span className="quick-saving" role="status" />
          ) : (
            <>
              <button
                className="icon-button"
                onClick={() => onAnswer("snooze")}
                disabled={disabled}
                title={t("snooze")}
                aria-label={t("snoozeCue")}
              >
                <Icon name="snooze" size={13} />
              </button>
              <button
                className="orange-disc cue-complete"
                onClick={() => onAnswer("complete")}
                disabled={disabled}
                aria-label={periodic ? t("doneThisTime") : t("completeReminder")}
              >
                <Icon name="check" size={12} />
              </button>
            </>
          )}
        </div>
      )}
    </motion.article>
  );
}
