import type { ReactNode, RefObject } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { Board } from "@todocue/client";
import { client, exportJson, hidePanel, quitApp, startDrag, type ConnectionState } from "./bridge.js";
import { Mark, Numeral } from "./components.js";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { HeaderSwap } from "./motionKit.js";
import { applyTextScale, readTextScale, TEXT_SCALES } from "./textScale.js";
import { useState } from "react";
import { chord, platform } from "./platform.js";
import { OfflineBanner } from "./states.js";
import { motionTokens } from "./tokens.js";
import type { NotifyInput } from "./toast.js";
import { isTool, toolLabel } from "./Toolbox.js";
import { WindowsHomeHeader } from "./WindowsHome.js";
import type { PanelRoute as Route } from "./panelVisibility.js";

type View = "today" | "upcoming" | "all";

/**
 * The header tile: the brand row (back, tools, more, hide; calendar and pin live in the "more"
 * menu, and a pinned panel marks the "more" button), then either the view
 * switch with today's count or the current page's title, and the offline banner when disconnected.
 */
export function PanelHeader({
  route,
  view,
  onView,
  reduced,
  revealRef,
  language,
  commandKey,
  board,
  count,
  completed,
  pinned,
  notice,
  menuOpen,
  onToggleMenu,
  editingPeriodic,
  editingTask,
  connection,
  retrying,
  onRetry,
  onBack,
  onNavigate,
  onError,
}: {
  route: Route;
  view: View;
  onView: (view: View) => void;
  reduced: boolean;
  revealRef: RefObject<HTMLElement | null>;
  language: string;
  commandKey: string;
  board: Board | null;
  count: number;
  completed: number;
  pinned: boolean;
  /** A notification problem, as a badge in the brand row (macOS; Windows shows it in the footer). */
  notice?: ReactNode;
  menuOpen: boolean;
  onToggleMenu: () => void;
  /** The periodic form is editing an existing rule (not making a new one). */
  editingPeriodic: boolean;
  /** The task form is editing an existing task (not making a new one). */
  editingTask: boolean;
  connection: ConnectionState;
  retrying: boolean;
  onRetry: () => void;
  onBack: () => void;
  onNavigate: (route: Route) => void;
  onError: (message: string) => void;
}) {
  const t = translate(language);
  return (
    <motion.header className={`tile ${route === "settings" ? "" : "graphite"} panel-header`} data-route={route} ref={revealRef}>
      <div className="brand" onPointerDown={(event) => {
        if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
        event.preventDefault();
        void startDrag().catch((error) => onError(String(error)));
      }}>
        {route === "list" ? (
          <Mark />
        ) : (
          <button
            className="icon-button back-button"
            onClick={onBack}
            aria-label={t("cancel")}
            title={`${t("cancel")} (${chord("[")})`}
          >
            <Icon name="back" />
          </button>
        )}
        <span>{route === "settings" ? t("settings") : "TodoCue"}</span>
        <div
          className="drag-zone"
          aria-hidden="true"
        />
        {route === "list" && (
          <button className="icon-button" onClick={() => onNavigate("tools")}
            aria-label={toolLabel("tools", language)} title={`${toolLabel("tools", language)} (${chord(commandKey.toUpperCase())})`}>
            <Icon name="tools" />
          </button>
        )}
        {notice}
        <button
          className={`icon-button more-button ${pinned ? "is-pinned" : ""}`}
          onClick={onToggleMenu}
          aria-expanded={menuOpen}
          aria-label={pinned ? `${t("moreActions")} · ${t("pinPanel")}` : t("moreActions")}
          title={t("moreActions")}
        >
          <Icon name="more" />
        </button>
        <button
          className="icon-button"
          onClick={() => void hidePanel()}
          aria-label={t("hide")}
          title={platform === "windows"
            ? t("hidePanelWindows")
            : t("hidePanelHint")}
        >
          <Icon name="close" />
        </button>
      </div>
      <AnimatePresence initial={false} mode="popLayout">
      {route === "list" ? (
        <HeaderSwap key="list" reduced={reduced}>
          {platform === "windows" ? (
            <WindowsHomeHeader view={view} label={t} onView={onView} language={language}
              onCompleted={() => onNavigate("completed")} context={board?.context} count={count} completed={completed} />
          ) : (
            <>
              {/* The labels are the switch; the lit orange dot under the current one slides to the new
                  view (a row of separate dots used to sit beside the labels and read as radio buttons). */}
              <nav className="tabs view-switch" aria-label={t("taskViews")}>
                {(["today", "upcoming", "all"] as const).map((tab) => (
                  <button
                    key={tab}
                    onClick={() => onView(tab)}
                    aria-current={view === tab ? "page" : undefined}
                    className={view === tab ? "selected" : ""}
                  >
                    {t(tab)}
                    {view === tab && (
                      <motion.span
                        className="view-dot"
                        layoutId={reduced ? undefined : "selected-view"}
                        transition={motionTokens.snap}
                      />
                    )}
                  </button>
                ))}
              </nav>
              <div className="instrument">
                <Numeral value={count} />
                <div className="instrument-caption">
                  <strong>
                    {view === "upcoming" ? t("captionUpcoming") : t("captionTodos")}
                  </strong>
                  <time>
                    {view === "today"
                      ? `${board ? new Intl.DateTimeFormat(language, { month: "long", day: "numeric", weekday: "short", timeZone: board.context.timezone }).format(new Date(board.context.now)) : "—"} · ${t("completed")} ${completed}`
                      : view === "all"
                        ? t("byProject")
                        : t("byPlanDate")}
                  </time>
                </div>
              </div>
            </>
          )}
        </HeaderSwap>
      ) : (
        route !== "detail" && (
          <HeaderSwap key={route} reduced={reduced}>
          <h1 className="page-heading">
            {isTool(route) ? toolLabel(route, language) : route === "settings"
              ? t("preferences")
              : route === "calendar"
                ? t("calendar")
                : route === "completed"
                  ? t("completed")
                  : route === "periodic"
                    ? t("periodicReminders")
                    : route === "periodicForm"
                      ? editingPeriodic
                        ? t("editPeriodic")
                        : t("addReminder")
                      : editingTask
                        ? t("edit")
                        : t("rememberOne")}
          </h1>
          </HeaderSwap>
        )
      )}
      </AnimatePresence>
      {!connection.online && (
        <OfflineBanner
          language={language}
          message={connection.message}
          retrying={retrying}
          onRetry={onRetry}
        />
      )}
    </motion.header>
  );
}

/** The "more" menu under the header. Every choice closes it; hovering away closes it too. */
export function PanelHeaderMenu({ reduced, language, online, pinned, onTogglePin, onOpenCalendar, onKeyCard, onClose, onNewTask, onNewPeriodic, onNavigate, onRefresh, onNotify, onError }: {
  language: string;
  online: boolean;
  pinned: boolean;
  onTogglePin: () => void;
  onOpenCalendar: () => void;
  onKeyCard: () => void;
  reduced: boolean;
  onClose: () => void;
  onNewTask: () => void;
  onNewPeriodic: () => void;
  onNavigate: (route: Route) => void;
  onRefresh: () => void;
  onNotify: (input: NotifyInput) => void;
  onError: (message: string) => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  const [textScale, setTextScale] = useState(readTextScale);
  return (
    <motion.div
      className="header-menu graphite"
      onMouseLeave={onClose}
      // Grows out of the ⋯ button it belongs to, and folds back into it.
      style={{ originX: 1, originY: 0 }}
      initial={{ opacity: 0, scale: reduced ? 1 : 0.94, y: reduced ? 0 : -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: reduced ? 1 : 0.96, y: reduced ? 0 : -2, transition: { duration: 0.12 } }}
      transition={reduced ? { duration: 0.1 } : motionTokens.snap}
    >
      <button
        disabled={!online}
        onClick={() => {
          onNewTask();
          onClose();
        }}
      >
        <Icon name="plus" />
        {t("newTask")}
      </button>
      <button
        disabled={!online}
        onClick={() => {
          onNewPeriodic();
          onClose();
        }}
      >
        <Icon name="clock" />
        {t("addReminder")}
      </button>
      <button
        onClick={() => {
          onNavigate("periodic");
          onClose();
        }}
      >
        <Icon name="repeat" />
        {t("periodicRemindersMenu")}
      </button>
      <button
        onClick={() => {
          onOpenCalendar();
          onClose();
        }}
      >
        <Icon name="calendar" />
        {t("openCalendar")}
        <kbd className="header-menu-shortcut">{chord("⇧K")}</kbd>
      </button>
      <button
        role="menuitemcheckbox"
        aria-checked={pinned}
        title={platform === "windows"
          ? pinned ? t("unpinPanelWindows") : t("pinPanelWindows")
          : pinned ? t("unpinPanel") : t("pinPanelHint")}
        onClick={() => {
          onTogglePin();
          onClose();
        }}
      >
        <Icon name="pin" />
        {t("pinPanel")}
        {pinned && <span className="header-menu-check"><Icon name="check" size={12} /></span>}
      </button>
      <button
        onClick={() => {
          onNavigate("completed");
          onClose();
        }}
      >
        <Icon name="check" />
        {t("completed")}…
      </button>
      <button
        onClick={() => {
          onNavigate("settings");
          onClose();
        }}
      >
        <Icon name="settings" />
        {t("settings")}
      </button>
      <button
        onClick={() => {
          onRefresh();
          onClose();
        }}
      >
        <Icon name="repeat" />
        {t("refresh")}
      </button>
      <button
        onClick={() => {
          void client
            .export()
            .then((bundle) =>
              exportJson(
                `todocue-export-${new Date().toLocaleDateString("sv-SE")}.json`,
                JSON.stringify(bundle, null, 2),
              ),
            )
            .then((path) => {
              const name = path.split(/[\\/]/).pop() ?? path;
              onNotify({ message: p.exportedTo(name) });
            })
            .catch((failure) => onError(String(failure)));
          onClose();
        }}
      >
        ↓ {t("exportJson")}
      </button>
      <div className="header-menu-scale" role="group" aria-label={t("textSize")}>
        <span>{t("textSize")}</span>
        {TEXT_SCALES.map((scale, index) => (
          <button key={scale} type="button" aria-pressed={textScale === scale}
            aria-label={t((["textSizeStandard", "textSizeLarger", "textSizeLargest"] as const)[index]!)}
            onClick={() => { applyTextScale(scale, document.documentElement, localStorage); setTextScale(scale); }}>
            <span style={{ fontSize: 10 + index * 2.5 }}>A</span>
          </button>
        ))}
      </div>
      <button
        onClick={() => {
          onKeyCard();
          onClose();
        }}
      >
        <Icon name="keyboard" />
        {t("keyboardShortcuts")}
        <kbd className="header-menu-shortcut">?</kbd>
      </button>
      <div className="header-menu-divider" role="separator" />
      <button
        onClick={() => {
          onClose();
          void quitApp();
        }}
      >
        <Icon name="power" />
        {t("quitApp")}
      </button>
    </motion.div>
  );
}
