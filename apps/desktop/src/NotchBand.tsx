import { motion } from "motion/react";
import { Mark } from "./components.js";
import { phrases, translate } from "./i18n.js";
import { NotchCount } from "./NotchCue.js";

/**
 * The always-visible band: the reminder badge (or the mark) on the left wing, the hardware notch's
 * housing in the middle, and today's remaining count (or the offline glyph) on the right.
 */
export function NotchBand({ bandHeight, placement, housingWidth, cues, remaining, online, hasBoard, pulse, reduced, language, onClick }: {
  bandHeight: number;
  placement: string;
  housingWidth: number;
  /** Reminders waiting. */
  cues: number;
  remaining: number;
  online: boolean;
  hasBoard: boolean;
  /** Bumped when a folded stack should breathe once. */
  pulse: number;
  reduced: boolean;
  language: string;
  onClick: () => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  return (
    <button
      className="notch-band"
      style={{ height: bandHeight }}
      onClick={onClick}
      aria-label={
        cues > 0
          ? p.bandWaiting(cues, remaining)
          : !online ? t("bandOffline")
          : hasBoard ? p.bandRemaining(remaining)
          : t("openQuickLook")
      }
    >
      <span className="notch-wing notch-wing-left">
        {cues > 0 ? (
          <span className="notch-badge">
            {pulse > 0 && !reduced && (
              <motion.span
                key={pulse}
                className="notch-pulse"
                initial={{ scale: 1, opacity: 0.8 }}
                animate={{ scale: 1.7, opacity: 0 }}
                transition={{ duration: 0.9, ease: "easeOut" }}
              />
            )}
            <NotchCount value={cues} />
          </span>
        ) : (
          <Mark />
        )}
      </span>
      <span className="notch-housing" aria-hidden="true" style={{ height: bandHeight, width: placement === "top" ? housingWidth : 0 }} />
      <span className="notch-wing notch-count">
        {!online ? (
          <svg className="notch-offline" viewBox="0 0 24 24" aria-label={t("offline")}>
            <path d="M3 9a14 14 0 0 1 18 0M6 13a9 9 0 0 1 12 0M9.500 17a4 4 0 0 1 5 0M4 4l16 16" />
          </svg>
        ) : hasBoard ? (
          <NotchCount value={remaining} />
        ) : (
          "—"
        )}
      </span>
    </button>
  );
}
