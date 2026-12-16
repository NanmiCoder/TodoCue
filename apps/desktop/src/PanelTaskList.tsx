import type { RefObject } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { client } from "./bridge.js";
import { Gauge, TaskRow } from "./components.js";
import { menuTriggers, type MenuAnchor } from "./ContextMenu.js";
import type { DragProjection, TaskGroup } from "./drag.js";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { TaskMetadata } from "./metadata.js";
import { TabSwap, VerticalSwap } from "./motionKit.js";
import { platform } from "./platform.js";
import { EmptyState, emptyCopy } from "./states.js";
import { TaskWindow } from "./TaskWindow.js";
import { TodayTimeline } from "./TodayTimeline.js";
import { OVERDUE_CLEANUP_FROM } from "./triage.js";
import { motionTokens } from "./tokens.js";
import type { NotifyInput } from "./toast.js";
import { WindowsEmpty } from "./WindowsHome.js";

type View = "today" | "upcoming" | "all";

/** What a row can do; the same for every list in the panel. */
export interface RowActions {
  openTask: (task: Task) => void;
  openTaskMenu: (task: Task, anchor: MenuAnchor) => void;
  complete: (task: Task, feedbackDone?: boolean) => Promise<boolean>;
}

/**
 * "Next up" above today's list: a plain row on Windows, a card with its reason and progress
 * elsewhere. The card cross-fades when the next task changes.
 */
export function PanelNext({ next, show, board, language, online, saving, finishing, reduced, count, completed, revealRef, actions }: {
  next?: Task;
  show: boolean;
  board: Board | null;
  language: string;
  online: boolean;
  saving: boolean;
  finishing: Set<string>;
  reduced: boolean;
  count: number;
  completed: number;
  revealRef: RefObject<HTMLElement | null>;
  actions: RowActions;
}) {
  const t = translate(language);
  const { openTask, openTaskMenu, complete } = actions;
  return (
    <AnimatePresence initial={false} mode="popLayout">
    {show && next && (platform === "windows" ? (
      <motion.section key="next-row" className="win-next" ref={revealRef}>
        <h3>{t("next")}</h3>
        <TaskRow task={next} today={board?.context.today} disabled={!online || saving}
          onOpen={openTask} onMenu={openTaskMenu} onComplete={task => complete(task, true)} />
      </motion.section>
    ) : (
      <motion.section
        key="next-card"
        className="tile frost next-card"
        {...menuTriggers((anchor) => openTaskMenu(next, anchor))}
        ref={revealRef}
        style={{ originY: 0 }}
        initial={{ opacity: 0, scale: reduced ? 1 : 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: reduced ? 1 : 0.96 }}
        transition={reduced ? { duration: 0.12 } : motionTokens.list}
      >
        <div className="next-heading">
          <span className="eyebrow">NEXT</span>
          <span>{t("next")}</span>
          <span className="next-reason">
            {board?.next.next?.group === "overdue"
              ? t("overdue")
              : board?.next.next?.group === "due_today"
                ? t("must")
                : board?.next.next?.group ===
                    "scheduled_reached"
                  ? t("plannedTimeReached")
                  : t("unscheduled")}
          </span>
        </div>
        <div className="next-body">
          <div className="next-swap">
          <AnimatePresence initial={false} mode="popLayout">
          <VerticalSwap key={next.id} reduced={reduced}>
            <button
              className={`next-title ${finishing.has(next.id) ? "finishing-title" : ""}`}
              onClick={() => openTask(next)}
            >
              {next.title}
            </button>
            <TaskMetadata
              task={next}
              language={language}
              today={board?.context.today}
            />
            <div className="next-actions">
              <button
                className="pill"
                disabled={
                  !online ||
                  saving ||
                  finishing.has(next.id)
                }
                onClick={() => void complete(next)}
              >
                <span className="orange-disc">
                  <Icon name="check" />
                </span>
                {t("complete")}
              </button>
              <button
                className="icon-button"
                onClick={() => openTask(next)}
                aria-label={t("details")}
              >
                <Icon name="open" />
              </button>
            </div>
          </VerticalSwap>
          </AnimatePresence>
          </div>
          <Gauge
            completed={completed}
            total={count + completed}
          />
        </div>
      </motion.section>
    ))}
    </AnimatePresence>
  );
}

/**
 * The task list tile: search (in "all"), the groups with their manual-order reset, the empty and
 * loading states, and today's completed tasks. Rows slide in from the side of the lit view dot.
 */
export function PanelTaskList({
  view,
  viewDirection,
  board,
  groups,
  visibleCount,
  hasNext,
  completed,
  search,
  onSearch,
  completedExpanded,
  onToggleCompleted,
  language,
  online,
  saving,
  finishing,
  reduced,
  windowsHome,
  drag,
  onDrag,
  revealRef,
  run,
  notify,
  onFocusQuickAdd,
  onViewCompleted,
  triageOffer,
  onTriage,
  onTriageAllToday,
  onTriageDismiss,
  todayLayout,
  onTodayLayout,
  onSchedule,
  onResize,
  actions,
}: {
  view: View;
  viewDirection: number;
  board: Board | null;
  groups: TaskGroup[];
  visibleCount: number;
  hasNext: boolean;
  completed: number;
  search: string;
  onSearch: (value: string) => void;
  completedExpanded: boolean;
  onToggleCompleted: () => void;
  language: string;
  online: boolean;
  saving: boolean;
  finishing: Set<string>;
  reduced: boolean;
  windowsHome: boolean;
  drag: DragProjection | null;
  onDrag: (task: Task, group: string, event: import("react").PointerEvent<HTMLButtonElement>) => void;
  revealRef: RefObject<HTMLElement | null>;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
  notify: (input: NotifyInput) => void;
  onFocusQuickAdd: () => void;
  onViewCompleted: () => void;
  /** How many left-over tasks the once-a-day prompt offers to sort out (0: no prompt). */
  triageOffer: number;
  onTriage: (kind: "morning" | "overdue") => void;
  onTriageAllToday: () => void;
  onTriageDismiss: () => void;
  /** Today as a list or as a timeline (remembered per device). */
  todayLayout: "list" | "timeline";
  onTodayLayout: (layout: "list" | "timeline") => void;
  /** Give a task a clock time today (the timeline's drag and drop). */
  onSchedule: (task: Task, minutes: number) => Promise<unknown>;
  onResize: (task: Task, minutes: number) => Promise<unknown>;
  actions: RowActions;
}) {
  const t = translate(language);
  const p = phrases(language);
  const { openTask, openTaskMenu, complete } = actions;
  return (
    <motion.section
      layout="position"
      transition={reduced ? { duration: 0.12 } : motionTokens.list}
      ref={revealRef}
      className="tile graphite task-list"
      aria-label={t(view)}
    >
      {view === "all" && (
        <div className="search-field">
          <Icon name="search" />
          <input
            aria-label={t("searchTasks")}
            placeholder={t("searchPlaceholder")}
            value={search}
            onChange={(event) => onSearch(event.target.value)}
          />
          {search && (
            <button
              type="button"
              className="search-clear"
              aria-label={t("clearSearch")}
              title={t("clearSearch")}
              onClick={() => onSearch("")}
            >
              <Icon name="close" size={10} />
            </button>
          )}
        </div>
      )}
      {view === "today" && triageOffer > 0 && (
        <div className="triage-prompt" role="status">
          <Icon name="sun" size={16} />
          <div>
            <strong>{p.leftFromEarlier(triageOffer)}</strong>
            <span>{t("triagePromptBody")}</span>
          </div>
          <div className="triage-prompt-actions">
            <button type="button" className="triage-prompt-main" disabled={!online || saving} onClick={() => onTriage("morning")}>
              {t("triageSortOut")}
            </button>
            <button type="button" disabled={!online || saving} onClick={onTriageAllToday}>
              {t("triageAllToday")}
            </button>
            <button type="button" className="icon-button" aria-label={t("triageNotNow")} title={t("triageNotNow")} onClick={onTriageDismiss}>
              <Icon name="close" size={11} />
            </button>
          </div>
        </div>
      )}
      {view === "today" && board && (
        <div className="today-mode" role="group" aria-label={t("todayLayoutLabel")}>
          {(["list", "timeline"] as const).map((layout) => (
            <button
              key={layout}
              type="button"
              aria-pressed={todayLayout === layout}
              onClick={() => onTodayLayout(layout)}
            >
              <Icon name={layout === "list" ? "list" : "timeline"} size={13} />
              {layout === "list" ? t("listLayout") : t("timelineLayout")}
            </button>
          ))}
        </div>
      )}
      <AnimatePresence initial={false} mode="popLayout">
      <TabSwap key={`${view}:${view === "today" ? todayLayout : ""}`} direction={viewDirection} reduced={reduced}>
      {view === "all" && search.trim() && (
        <p className="search-hint">
          {t("searchHint")}
        </p>
      )}
      {!board && online ? (
        <div className="skeleton" />
      ) : view === "today" && todayLayout === "timeline" && board ? (
        <TodayTimeline
          board={board}
          language={language}
          disabled={!online || saving}
          reduced={reduced}
          onOpen={openTask}
          onMenu={openTaskMenu}
          onComplete={(task) => complete(task, true)}
          onSchedule={onSchedule}
          onResize={onResize}
        />
      ) : visibleCount === 0 && !(view === "today" && hasNext) ? (
        !board ? (
          <EmptyState
            icon="clock"
            title={t("connectFirst")}
          />
        ) : platform === "windows" ? (
          <WindowsEmpty view={view} language={language} completed={completed}
            searching={view === "all" && !!search.trim()} />
        ) : (
          <EmptyState {...emptyCopy(view, !!search.trim(), completed, language)}
            onAction={view !== "upcoming" && !search.trim() ? onFocusQuickAdd : undefined}
          />
        )
      ) : (
        groups
          .filter(
            (group) => group.tasks.length || view === "all",
          )
          .map((group) => (
            <section key={group.key}>
              {group.label && (
                <h3
                  data-drop-group={group.key}
                  data-before-id={group.headId ?? group.tasks[0]?.id ?? ""}
                >
                  {group.label}
                  <span>{group.tasks.length}</span>
                  {view === "today" && group.key.endsWith(":overdue") && group.tasks.length >= OVERDUE_CLEANUP_FROM && (
                    <button type="button" className="overdue-cleanup" disabled={!online || saving} onClick={() => onTriage("overdue")}>
                      {t("overdueCleanup")}
                    </button>
                  )}
                  {board?.ordering.groups.some(
                    (order) =>
                      order.view === view &&
                      order.group === group.key &&
                      order.taskIds.length > 0,
                  ) && (
                    <button
                      className="group-reset"
                      disabled={
                        !online ||
                        saving ||
                        !!drag
                      }
                      onClick={() =>
                        void run(async () => {
                          const result =
                            await client.resetOrder({
                              view,
                              group: group.key,
                              expectedRevision:
                                board!.ordering.revision,
                            });
                          notify({
                            message: t("orderRestored"),
                            undo: { kind: "order", token: result.undoToken },
                          });
                        })
                      }
                      aria-label={p.restoreOrderIn(group.label)}
                      title={t("manualOrder")}
                    >
                      <Icon name="repeat" size={10} />
                    </button>
                  )}
                </h3>
              )}
              <TaskWindow
                tasks={group.tasks}
                dragging={!!drag}
                renderTask={task => (
                  <TaskRow
                    group={group.key}
                    dragging={
                      drag?.task.id === task.id
                    }
                    showProject={view !== "all"}
                    compactToday={view === "today"}
                    today={board?.context.today}
                    onDrag={(task, event) =>
                      onDrag(task, group.key, event)
                    }
                    key={task.id}
                    task={task}
                    disabled={!online || saving}
                    completingExternal={finishing.has(task.id)}
                    onComplete={async (task) => {
                      return complete(task, true);
                    }}
                    onOpen={openTask}
                    onMenu={openTaskMenu}
                  />
                )}
              />
              <div
                className="group-end"
                data-drop-group={group.key}
                data-before-id=""
              />
            </section>
          ))
      )}
      {view === "today" && todayLayout === "list" && completed > 0 && (
        <div className="completed-today">
          <div className="completed-today-heading">
            <button
              aria-expanded={completedExpanded}
              aria-label={p.toggleCompletedToday(completedExpanded)}
              onClick={onToggleCompleted}
            >
              <Icon
                name="chevron"
                size={10}
                style={{
                  transform: completedExpanded
                    ? "rotate(90deg)"
                    : undefined,
                }}
              />
              {t("completedToday")}{" "}
              {completed}
            </button>
            <button onClick={onViewCompleted}>
              {t("viewAll")}
            </button>
          </div>
          <TaskWindow
            tasks={completedExpanded ? board?.today.completed ?? [] : []}
            renderTask={task => (
              <TaskRow
                key={task.id}
                task={task}
                today={board?.context.today}
                disabled={!online || saving}
                onOpen={openTask}
                onMenu={openTaskMenu}
                onComplete={(task) => complete(task, true)}
              />
            )}
          />
        </div>
      )}
      </TabSwap>
      </AnimatePresence>
    </motion.section>
  );
}
