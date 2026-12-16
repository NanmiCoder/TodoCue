import { useReducedMotion } from "./useReducedMotion.js";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { RuntimeEvent, Task } from "@todocue/shared";
import {
  client,
  hidePanel,
  focusPanel,
  loadSettings,
  native,
  onPanelRevealed,
  saveSettings,
  type DesktopSettings,
  defaults,
} from "./bridge.js";
import { phrases, translate } from "./i18n.js";
import { failureOf, isNotFound } from "./errors.js";
import { platform } from "./platform.js";
import { localInstant } from "./timeline.js";
import { TriageDeck } from "./TriageDeck.js";
import { AgentReview } from "./AgentReview.js";
import { KeyCard } from "./KeyCard.js";
import { DayClear } from "./DayClear.js";
import { Welcome, welcomeDue } from "./Welcome.js";
import { dropTask, fileBase64 } from "./dropIn.js";
import { keysBelongElsewhere, listKey, ROW_SELECTOR, stepFocus } from "./listKeys.js";
import { leftovers, markTriaged, moveTo, overdueTasks, triageDue, triageTarget, type TriageChoice } from "./triage.js";
import type { UndoAction } from "./toast.js";
import { afterTaskDeleted, removeTolerantly } from "./deletion.js";
import { latestTask as latestOf } from "./taskLookup.js";
import { returnFocusTarget } from "./menuModel.js";
import { useToasts } from "./useToasts.js";
import { NotFoundPage, NotificationBadge } from "./states.js";
import { useNotificationHealth } from "./useNotificationHealth.js";
import { isTool, PageBoundary, Toolbox } from "./Toolbox.js";
import { needsPanelFocus, panelVisibility, watchPanelBlur, type PanelRoute as Route } from "./panelVisibility.js";
import { isSmartCapture } from "./captureParser.js";
import { RescheduleDialog } from "./RescheduleDialog.js";
import { useContextMenu, type MenuAnchor } from "./ContextMenu.js";
import { delegateCommands, taskMenuItems, type TaskMenuCommands } from "./taskMenu.js";
import { taskCommands } from "./taskCommands.js";
import { Detail } from "./Detail.js";
import { afterSave, composerDraft, newDraft, type TaskDraft } from "./drafts.js";
import { Icon } from "./icons.js";
import { EdgePreviewButton } from "./EdgePreviewButton.js";
import { quickPlan } from "./WindowsHome.js";
import type { CalendarState } from "./pages.js";
import { newPeriodicDraft, type PeriodicDraft } from "./periodicDraft.js";
import { rescheduleUndo, shiftDate } from "./dates.js";
import type { PeriodicReminder } from "@todocue/shared";
import { tabDirection, useReveal, watchReveal } from "./motionKit.js";
import { useRuntime } from "./useRuntime.js";
import { ResizeEdge } from "./ResizeEdge.js";
import { Composer } from "./Composer.js";
import { LOCAL_TARGETS, usePanelTargets, type PanelTarget } from "./PanelTargets.js";
import { usePanelShortcuts } from "./PanelShortcuts.js";
import { DragCard, usePanelDrag } from "./PanelDrag.js";
import { DeleteConfirmation, PastDeadlineConfirmation } from "./PanelDialogs.js";
import { PanelHeader, PanelHeaderMenu } from "./PanelHeader.js";
import { PanelQuickAdd, useQuickAdd } from "./PanelQuickAdd.js";
import { PanelNext, PanelTaskList, type RowActions } from "./PanelTaskList.js";
import { panelGroups } from "./PanelGroups.js";
import { PanelToast } from "./PanelToast.js";
import { RouteSurface } from "./PanelRouteSurface.js";

const SettingsPage = lazy(() => import("./SettingsPage.js").then(module => ({ default: module.SettingsPage })));
const CalendarPage = lazy(() => import("./pages.js").then(module => ({ default: module.CalendarPage })));
const CompletedPage = lazy(() => import("./pages.js").then(module => ({ default: module.CompletedPage })));
const PeriodicPage = lazy(() => import("./pages.js").then(module => ({ default: module.PeriodicPage })));
const PeriodicForm = lazy(() => import("./pages.js").then(module => ({ default: module.PeriodicForm })));

export function Panel() {
  const {
    board: liveBoard,
    rules,
    connection,
    error: runtimeError,
    revision: eventRevision,
    refresh,
    reconnect,
  } = useRuntime((event) => healthEvent.current(event));
  // useRuntime starts before the toast slot exists; reminder events reach the health hook through this ref.
  const healthEvent = useRef<(event: RuntimeEvent) => void>(() => undefined);
  const [settings, setSettings] = useState<DesktopSettings>(defaults);
  const [view, setView] = useState<"today" | "upcoming" | "all">("today");
  const [route, setRoute] = useState<Route>("list");
  const history = useRef<
    { route: Route; task?: Task; periodic?: PeriodicReminder }[]
  >([]);
  const [pendingTarget, setPendingTarget] = useState<PanelTarget | null>(null);
  const [formSession, setFormSession] = useState("");
  const activePage = useRef({ route, session: formSession });
  activePage.current = { route, session: formSession };
  const [calendarState, setCalendarState] = useState<CalendarState>({
    span: "month",
    anchor: new Date().toLocaleDateString("en-CA"),
    selected: new Date().toLocaleDateString("en-CA"),
    collapsed: false,
  });
  const [completedQuery, setCompletedQuery] = useState("");
  const listScroll = useRef<HTMLDivElement>(null);
  const [retrying, setRetrying] = useState(false);
  const [periodicDraft, setPeriodicDraft] = useState<PeriodicDraft>(() =>
    newPeriodicDraft(),
  );
  const periodicDrafts = useRef(new Map<string, PeriodicDraft>());
  const [periodicSelected, setPeriodicSelected] = useState<
    PeriodicReminder | undefined
  >();
  const [quickDate, setQuickDate] = useState<string | undefined>();
  const [search, setSearch] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [panelPinned, setPanelPinned] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  /** The card-by-card cleanup, and a counter that re-reads the "already triaged today" mark. */
  const [triage, setTriage] = useState<{ kind: "morning" | "overdue"; tasks: Task[] } | null>(null);
  const [, setTriageMark] = useState(0);
  const [keyCard, setKeyCard] = useState(false);
  /** Shown once when the last open task of today is completed from this panel. */
  const [dayClear, setDayClear] = useState(false);
  const [, setWelcomeMark] = useState(0);
  /** Something from outside (files, a link, text) is being dragged over the list. */
  const [dropping, setDropping] = useState(false);
  const takesDrop = (event: ReactDragEvent) => route === "list" && connection.online &&
    [...event.dataTransfer.types].some((type) => type === "Files" || type === "text/uri-list" || type === "text/plain");
  const acceptDrop = async (event: ReactDragEvent) => {
    const today = boardRef.current?.context.today;
    if (!today) return;
    const files = await Promise.all([...event.dataTransfer.files].map(async (file) => ({
      name: file.name, type: file.type, size: file.size, dataBase64: file.size <= 10 * 1024 * 1024 ? await fileBase64(file) : undefined,
    })));
    const dropped = dropTask({ files, uri: event.dataTransfer.getData("text/uri-list"), text: event.dataTransfer.getData("text/plain") }, today, settings.language);
    if (!dropped) return;
    if (dropped.kind === "problem") notify({ message: dropped.message, kind: "error" });
    else if (dropped.kind === "lines") beginCapture(dropped.text, false);
    else void run(async () => {
      const { task } = await client.createTask(dropped.input);
      notify({ message: phrases(settings.language).addedTask(task.title) });
    });
  };
  const remainingToday = useRef<number | null>(null);
  const [todayLayout, setTodayLayout] = useState<"list" | "timeline">(() =>
    localStorage.getItem("todocue.todayLayout") === "timeline" ? "timeline" : "list");
  const chooseTodayLayout = (layout: "list" | "timeline") => {
    setTodayLayout(layout);
    localStorage.setItem("todocue.todayLayout", layout);
  };
  /** The timeline's drop: plan the task at that minute today, with undo back to its old plan. */
  const scheduleAt = (task: Task, minutes: number) => run(async () => {
    const today = boardRef.current?.context.today;
    if (!today) return;
    const { task: after } = await client.updateTask(task.id, {
      expectedVersion: task.version,
      scheduledDate: null,
      scheduledAt: localInstant(today, minutes),
    });
    const time = localInstant(today, minutes).slice(11);
    notify({
      message: phrases(settings.language).plannedFor(time),
      undo: rescheduleUndo(task, after),
    });
  });
  const [captureSeed, setCaptureSeed] = useState({ text: "", quick: false });
  const [pendingReschedule, setPendingReschedule] = useState<{ task: Task; date: string; locked?: boolean } | null>(null);
  const [selected, setSelected] = useState<Task | undefined>();
  const [draft, setDraft] = useState<TaskDraft>(() => newDraft());
  const [finishing, setFinishing] = useState<Set<string>>(new Set());
  const finishingRef = useRef(new Set<string>());
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Task | null>(null);
  // Where focus goes back to when the delete confirmation is dismissed without deleting.
  const deleteTrigger = useRef<HTMLElement | null>(null);
  const contextMenu = useContextMenu();
  const deleteCancel = useRef<HTMLButtonElement>(null);
  // Deleting is permanent, so the safe answer is the one under the keyboard.
  useEffect(() => { if (pendingDelete) deleteCancel.current?.focus(); }, [pendingDelete]);
  const { toast, state: toastState, notify, dismiss, clearErrors } = useToasts();
  // Anything that used to set a sticky error line now raises an error toast; null clears it.
  const setError = useCallback(
    (message: string | null) => (message ? notify({ message, kind: "error" }) : clearErrors()),
    [notify, clearErrors],
  );
  const health = useNotificationHealth({ online: connection.online, language: settings.language, notify });
  healthEvent.current = health.onEvent;
  // Settings (or the system settings behind it) may have changed things while the strip was out of sight.
  const refreshHealth = health.refresh;
  useEffect(() => { if (route === "list") void refreshHealth(); }, [route, refreshHealth]);
  const drafts = useRef(new Map<string, TaskDraft>());
  const quickAdd = useQuickAdd(route);
  const quick = quickAdd.text;
  const t = translate(settings.language);
  const p = phrases(settings.language);
  const reduced = useReducedMotion();
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => watchReveal(() => setRevealTick((tick) => tick + 1), onPanelRevealed), []);
  const headerReveal = useReveal<HTMLElement>(0, revealTick, !!reduced);
  const nextReveal = useReveal<HTMLElement>(1, revealTick, !!reduced, false);
  const listReveal = useReveal<HTMLElement>(2, revealTick, !!reduced);
  const quickReveal = useReveal<HTMLFormElement>(3, revealTick, !!reduced);
  const pageReveal = useReveal<HTMLDivElement>(1, revealTick, !!reduced, false);
  // The lit dot's direction decides which side the new rows arrive from.
  const previousView = useRef(view);
  const viewDirection = tabDirection(previousView.current, view);
  useEffect(() => {
    previousView.current = view;
    // Each tab starts at its top, as it did when every tab had its own scroller.
    listScroll.current?.scrollTo({ top: 0 });
  }, [view]);
  useEffect(() => {
    void loadSettings()
      .then(setSettings)
      .catch((error) => setError(String(error)));
  }, []);
  useEffect(() => {
    if (!native) return;
    let stopped = false;
    let dispose: (() => void) | undefined;
    void listen<DesktopSettings>("settings:changed", (event) =>
      setSettings(event.payload),
    ).then((stop) => {
      if (stopped) stop();
      else dispose = stop;
    });
    return () => {
      stopped = true;
      dispose?.();
    };
  }, []);
  const { taskDrag, moving, pendingMove, setPendingMove, announceMove } = usePanelDrag({
    board: liveBoard,
    view,
    disabled:
      !connection.online || saving || !!search.trim() || route !== "list",
    language: settings.language,
    onError: setError,
    notify,
    refresh,
    onReschedule: setPendingReschedule,
  });
  const { autoHide, releasable } = panelVisibility({
    route,
    view,
    pinned: panelPinned,
    busy: !!(saving || moving || retrying || pendingTarget || taskDrag.drag || finishing.size),
    hasInput: !!(search || quick || quickDate || drafts.current.size || periodicDrafts.current.size),
    hasOverlay: !!(pendingMove || pendingReschedule || pendingDelete || conflict || menuOpen || contextMenu.isOpen || toast),
  });
  useEffect(() => {
    if (native && platform === "windows") void invoke("panel_idle", { releasable }).catch(() => {});
  }, [releasable]);
  useLayoutEffect(() => {
    if (!native || platform !== "windows" || !autoHide) return;
    return watchPanelBlur(window, () => document.hasFocus(), () => {
      void hidePanel("blur").catch(error => setError(String(error)));
    });
  }, [autoHide]);
  const board = taskDrag.frozen ?? liveBoard;
  const boardRef = useRef(board);
  boardRef.current = board;
  usePanelTargets(setPendingTarget, setError);
  useEffect(() => {
    if (!pendingTarget || (!connection.online && !LOCAL_TARGETS.includes(pendingTarget.kind))) return;
    let stopped = false;
    void (async () => {
      if (pendingTarget.kind === "capture") {
        if (route === "capture") {
          window.dispatchEvent(new CustomEvent("todocue:capture", { detail: pendingTarget.id ?? "" }));
        } else {
          beginCapture(pendingTarget.id ?? "");
        }
      } else if (pendingTarget.kind === "reschedule" && pendingTarget.id) {
        const { task } = await client.getTask(pendingTarget.id);
        if (!stopped) setPendingReschedule({ task, date: shiftDate(planToday, 1) });
      } else if (pendingTarget.kind === "new_task") {
        edit(undefined, undefined, false, false);
      } else if (pendingTarget.kind === "new_periodic") {
        editPeriodic();
      } else if (pendingTarget.kind === "periodic_list") {
        navigate("periodic");
      } else if (pendingTarget.kind === "settings") {
        navigate("settings");
      } else if (pendingTarget.kind === "task" && pendingTarget.id) {
        const { task } = await client.getTask(pendingTarget.id);
        if (!stopped) {
          history.current = [{ route: "list" }];
          setSelected(task);
          setRoute("detail");
        }
      } else if (pendingTarget.kind === "task_edit" && pendingTarget.id) {
        // The notch menu's "Edit…": the panel opens on the task's form.
        const { task } = await client.getTask(pendingTarget.id);
        if (!stopped) edit(task);
      } else if (pendingTarget.kind === "task_delete" && pendingTarget.id) {
        // "Delete…": the panel opens and asks first, as the original does.
        const { task } = await client.getTask(pendingTarget.id);
        if (!stopped) {
          deleteTrigger.current = null;
          setPendingDelete(task);
        }
      } else if (pendingTarget.kind === "periodic" && pendingTarget.id) {
        const { reminder } = await client.getPeriodicReminder(pendingTarget.id);
        if (!stopped) {
          history.current = [{ route: "list" }];
          setPeriodicSelected(reminder);
          setRoute("periodic");
        }
      }
      if (!stopped) {
        setPendingTarget(null);
        setError(null);
      }
    })().catch((error) => {
      if (!stopped) {
        setError(String(error));
        if ((error as { code?: string }).code === "NOT_FOUND")
          setPendingTarget(null);
      }
    });
    return () => {
      stopped = true;
    };
  }, [pendingTarget, connection.online, eventRevision]);
  usePanelShortcuts(
    {
      commandKey: settings.commandKey,
      route,
      menuOpen,
      pendingDelete: !!pendingDelete,
      pendingMove: !!pendingMove,
      search,
      panelPinned,
      canWrite: connection.online && !saving && !taskDrag.drag,
    },
    toastState,
    {
      route,
      navigate,
      closeMenu: () => setMenuOpen(false),
      closeDelete,
      cancelMove: () => setPendingMove(null),
      back,
      clearSearch: () => setSearch(""),
      undo: (action) => void undoAction(action),
      newTask: () => edit(),
      focusQuickAdd: () => {
        void focusPanel().catch((error) => setError(String(error)));
        quickAdd.requestFocus();
        if (route !== "list") navigate("list");
      },
      refresh: () => void refresh(),
    },
  );
  useEffect(() => {
    document.documentElement.lang = settings.language;
  }, [settings.language]);
  useEffect(() => {
    // Offline already has its own banner with a retry button; only report failures while connected.
    if (runtimeError && connection.online) notify({ message: runtimeError, kind: "error" });
  }, [runtimeError, connection.online, notify]);
  function navigate(next: Route) {
    if (next !== route)
      history.current.push({
        route,
        task: selected,
        periodic: periodicSelected,
      });
    setRoute(next);
    setMenuOpen(false);
    setError(null);
  }
  function back() {
    const previous = history.current.pop();
    setRoute(previous?.route ?? "list");
    setSelected(previous?.task);
    setPeriodicSelected(previous?.periodic);
    setError(null);
    setConflict(false);
  }
  function openTask(task: Task) {
    navigate("detail");
    setSelected(task);
  }
  function beginCapture(text: string, fromQuick = false) {
    setCaptureSeed({ text, quick: fromQuick });
    navigate("capture");
  }
  function startFocus(task: Task) {
    navigate("focus");
    setSelected(task);
  }
  useEffect(() => {
    if (!selected || route === "form" || !connection.online) return;
    let stopped = false;
    const live =
      liveBoard?.all.find((task) => task.id === selected.id) ??
      liveBoard?.today.completed.find((task) => task.id === selected.id);
    if (live && live.version >= selected.version) {
      if (live.version > selected.version) setSelected(live);
    } else
      void client
        .getTask(selected.id)
        .then(({ task }) => {
          if (!stopped)
            setSelected((current) =>
              current?.id === task.id && current.version <= task.version
                ? task
                : current,
            );
        })
        .catch((error) => {
          // Deleted elsewhere while its page was open: leave the page and drop its draft.
          if (stopped || !isNotFound(error)) return;
          drafts.current.delete(selected.id);
          if (activePage.current.route === "detail") {
            notify({ message: t("taskDeleted") });
            back();
          }
        });
    return () => {
      stopped = true;
    };
  }, [eventRevision, liveBoard, selected?.id, route, connection.online]);
  function edit(task?: Task, title?: string, fromQuickAdd = false, focus = true) {
    if (focus) void focusPanel().catch(error => setError(String(error)));
    navigate("form");
    setFormSession(crypto.randomUUID());
    setSelected(task);
    const date = (route === "calendar" ? calendarState.selected : board?.context.today) ?? new Date().toISOString().slice(0, 10);
    const initial = task ? drafts.current.get(task.id) ?? newDraft(task, date)
      : composerDraft(drafts.current.get("new"), date, title, fromQuickAdd, route === "calendar");
    setDraft(windowsHome && fromQuickAdd && title?.trim() && !smartQuick
      ? { ...initial, ...quickPlan(date, quickAdd.options) } : initial);
    if (fromQuickAdd && title?.trim()) { quickAdd.clear(); quickAdd.request.current.edited(); }
    setConflict(false);
    setError(null);
  }
  function editPeriodic(rule?: PeriodicReminder) {
    void focusPanel().catch(error => setError(String(error)));
    navigate("periodicForm");
    setFormSession(crypto.randomUUID());
    setPeriodicSelected(rule);
    setPeriodicDraft(
      periodicDrafts.current.get(rule?.id ?? "new") ??
        newPeriodicDraft(rule, settings.language),
    );
  }
  /** One place that turns a failed write into a toast; a version conflict also refreshes the board. */
  function fail(error: unknown) {
    const failure = failureOf(error, settings.language);
    notify({ message: failure.message, kind: "error" });
    if (failure.reload) {
      setConflict(true);
      void refresh();
    }
  }
  async function run(action: () => Promise<unknown>) {
    if (!connection.online || saving) return false;
    setSaving(true);
    setError(null);
    try {
      await action();
      await refresh();
      return true;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      setSaving(false);
    }
  }
  async function undoAction(action: UndoAction) {
    // An undo that cannot run yet keeps its toast, so it can still be used a moment later.
    if (!connection.online || saving) return;
    dismiss();
    await run(async () => {
      if (action.kind === "reopen")
        await client.reopenTask(action.taskId, { expectedVersion: action.version });
      else if (action.kind === "order")
        await client.undoOrder({
          token: action.token,
          expectedRevision: boardRef.current!.ordering.revision,
        });
      else await taskCommands.undoReschedule(action);
    });
  }
  const next = board?.next.next?.task;
  const { groups, count, visibleCount } = panelGroups({
    board,
    view,
    search,
    t,
    language: settings.language,
    drag: taskDrag.drag,
    // The "next" card already is that task's row; listing it again below read as a duplicate.
    exclude: platform !== "windows" && view === "today" ? next?.id : undefined,
  });
  const completed = board?.today.completed.length ?? 0;
  const windowsHome = platform === "windows" && route === "list";
  const smartQuick = windowsHome && !!quick.trim() && isSmartCapture(quick);
  const showNext = view === "today" && next && (platform !== "windows" || !board?.today.items.some(item => item.task.id === next.id));
  useEffect(() => {
    const remaining = board?.today.items.length ?? null;
    const before = remainingToday.current;
    remainingToday.current = remaining;
    // Only a change seen live (not a board that opens already empty), and only with something done.
    if (before !== null && before > 0 && remaining === 0 && (board?.today.completed.length ?? 0) > 0) setDayClear(true);
  }, [board]);
  const triageOffer = route === "list" && view === "today" && !triage && triageDue(board);
  const finishTriage = (kind: "morning" | "overdue", handled: number) => {
    const today = boardRef.current?.context.today;
    if (today && kind === "morning") markTriaged(today);
    setTriageMark((value) => value + 1);
    setTriage(null);
    if (handled) notify({ message: phrases(settings.language).sortedTasks(handled) });
  };
  const chooseTriage = (task: Task, choice: TriageChoice) => run(async () => {
    const current = latestOf(boardRef.current, task);
    const today = boardRef.current!.context.today;
    if (choice === "drop") await taskCommands.cancel(current);
    else await client.updateTask(current.id, moveTo(current, triageTarget(choice, today), today));
  });
  const allLeftoversToday = () => run(async () => {
    const snapshot = boardRef.current!;
    for (const task of leftovers(snapshot)) {
      const current = latestOf(snapshot, task);
      await client.updateTask(current.id, moveTo(current, snapshot.context.today, snapshot.context.today));
    }
    markTriaged(snapshot.context.today);
    setTriageMark((value) => value + 1);
    notify({ message: translate(settings.language)("triageAllMoved") });
  });
  const addDate =
    route === "calendar" ? calendarState.selected : board?.context.today;
  async function complete(task: Task, feedbackDone = false) {
    if (!connection.online || saving || finishingRef.current.has(task.id))
      return false;
    setError(null);
    finishingRef.current.add(task.id);
    setFinishing(new Set(finishingRef.current));
    if (!feedbackDone)
      await new Promise((resolve) => setTimeout(resolve, reduced ? 120 : 420));
    try {
      const result = await (task.status === "done"
        ? client.reopenTask(task.id, { expectedVersion: task.version })
        : client.completeTask(task.id, { expectedVersion: task.version }));
      if (task.status !== "done")
        notify({
          message: p.completedTask(result.task.title),
          undo: { kind: "reopen", taskId: result.task.id, version: result.task.version },
        });
      if (selected?.id === task.id) setSelected(result.task);
      await refresh();
      return true;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      finishingRef.current.delete(task.id);
      setFinishing(new Set(finishingRef.current));
    }
  }
  // The row menu. A menu's items are built when it opens and it can stay open while the board
  // refreshes, so its commands go through `menuCommandsRef` (always this render's) and each one
  // looks the task up again in the live board: they write against the current version.
  const latestTask = (task: Task) => latestOf(liveBoard, task);
  const planToday = liveBoard?.context.today ?? calendarState.anchor;
  const menuCommands: TaskMenuCommands = {
    complete: (task) => void complete(latestTask(task), false),
    reopen: (task) => void run(() => taskCommands.reopen(latestTask(task))),
    snooze: (task) =>
      void run(async () => {
        await taskCommands.snooze(latestTask(task));
        notify({ message: t("panelSnoozed") });
      }),
    tomorrow: (task) => setPendingReschedule({ task: latestTask(task), date: shiftDate(planToday, 1) }),
    edit: (task) => edit(latestTask(task)),
    cancel: (task) => void run(() => taskCommands.cancel(latestTask(task))),
    skip: (task) => void run(() => taskCommands.skip(latestTask(task))),
    requestDelete: (task) => requestDelete(latestTask(task)),
  };
  const menuCommandsRef = useRef(menuCommands);
  menuCommandsRef.current = menuCommands;
  const [stableMenuCommands] = useState(() => delegateCommands(() => menuCommandsRef.current));
  const menuReturnFocus = useRef<HTMLElement | null>(null);
  function openTaskMenu(task: Task, anchor: MenuAnchor) {
    // A pointer-opened menu has no focused row to give focus back to; use the row's own button.
    const rowButton = document.querySelector<HTMLElement>(
      `[data-task-id="${CSS.escape(task.id)}"] .task-text`,
    );
    const returnFocus = returnFocusTarget(anchor.returnFocus, rowButton, document.body);
    menuReturnFocus.current = returnFocus;
    contextMenu.open(
      { ...anchor, returnFocus },
      taskMenuItems(task, {
        language: settings.language,
        online: connection.online,
        busy: saving || finishingRef.current.has(task.id),
        commands: stableMenuCommands,
      }),
      task.title,
    );
  }
  const rowActions: RowActions = { openTask, openTaskMenu, complete };
  // Single-key list control, installed once; everything it touches is read when the key is pressed.
  const listKeyState = useRef({ route, triage, keyCard, setView, focusQuickAdd: () => quickAdd.input.current?.focus() });
  listKeyState.current = { route, triage, keyCard, setView, focusQuickAdd: () => quickAdd.input.current?.focus() };
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const state = listKeyState.current;
      if (state.route !== "list" || state.triage || state.keyCard || event.defaultPrevented) return;
      if (keysBelongElsewhere(document.activeElement) || document.querySelector(".context-menu, .header-menu, dialog[open]")) return;
      const intent = listKey(event);
      if (!intent) return;
      if (intent.kind === "help") setKeyCard(true);
      else if (intent.kind === "type") state.focusQuickAdd();
      else if (intent.kind === "view") state.setView(intent.view);
      else if (intent.kind === "move") {
        const next = stepFocus([...document.querySelectorAll<HTMLElement>(ROW_SELECTOR)], document.activeElement, intent.by);
        if (!next) return;
        next.focus();
        next.scrollIntoView({ block: "nearest" });
      } else {
        const id = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-task-id]")?.dataset.taskId;
        const snapshot = boardRef.current;
        const task = id && [...(snapshot?.all ?? []), ...(snapshot?.today.completed ?? [])].find((item) => item.id === id);
        if (!task) return;
        if (intent.action === "complete") void (task.status === "todo" ? complete(task, true) : stableMenuCommands.reopen(task));
        else if (task.status === "todo" || intent.action === "edit" || intent.action === "requestDelete") stableMenuCommands[intent.action](task);
      }
      event.preventDefault();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A menu belongs to the page it was opened on, and its items were built for one connection state.
  useEffect(() => contextMenu.close(), [route, connection.online]);
  function requestDelete(task: Task) {
    deleteTrigger.current = menuReturnFocus.current;
    setPendingDelete(task);
  }
  /** Dismiss the delete confirmation without deleting, and hand focus back to where it came from. */
  function closeDelete() {
    setPendingDelete(null);
    const target = returnFocusTarget(deleteTrigger.current, null, document.body);
    deleteTrigger.current = null;
    // Not deferred to a frame: the dialog is still mounted, and moving focus away from it is harmless.
    target?.focus({ preventScroll: true });
  }
  async function confirmDelete(task: Task) {
    await run(async () => {
      const current = latestTask(task);
      // Already gone elsewhere counts as deleted, as in the native client.
      await removeTolerantly(() => taskCommands.remove(current));
      setPendingDelete(null);
      deleteTrigger.current = null;
      notify({
        message: p.deletedTask(task.title),
      });
      // Its draft goes with it, and so does any page of it: detail, or the edit form it was opened on.
      drafts.current.delete(task.id);
      const { stack, leaveTo } = afterTaskDeleted(
        { route, taskId: selected?.id },
        history.current,
        task.id,
      );
      history.current = stack;
      if (leaveTo !== undefined) {
        setRoute(leaveTo?.route ?? "list");
        setSelected(leaveTo?.task);
        setPeriodicSelected(leaveTo?.periodic);
        setConflict(false);
      } else if (selected?.id === task.id) setSelected(undefined);
    });
  }
  const quickForm = (
    <PanelQuickAdd
      quick={quickAdd}
      revealRef={route === "list" ? quickReveal : undefined}
      windowsHome={windowsHome}
      smart={smartQuick}
      clock={board?.context}
      addDate={addDate}
      today={board?.context.today}
      hasBoard={!!board}
      language={settings.language}
      online={connection.online}
      saving={saving}
      reduced={!!reduced}
      stillOnPage={() => activePage.current.route === route}
      run={run}
      notify={notify}
      onCapture={(text) => beginCapture(text, true)}
      onCompose={(title) => edit(undefined, title, true)}
    />
  );
  return (
    <main className={`panel-shell ${dropping ? "is-dropping" : ""}`} data-route={route}
      onDragOver={(event) => { if (!takesDrop(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy"; if (!dropping) setDropping(true); }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={(event) => { if (!takesDrop(event)) return; event.preventDefault(); setDropping(false); void acceptDrop(event); }}
      onPointerDownCapture={(event) => {
        if (native && platform === "windows" && event.target instanceof Element &&
            needsPanelFocus(event.currentTarget, event.target))
          void focusPanel().catch(error => setError(String(error)));
        if (event.target instanceof Element && !event.target.closest(".quick-row")) quickAdd.focusRevision.current++;
      }}
      onFocusCapture={(event) => {
        if (event.target instanceof Element && !event.target.closest(".quick-row")) quickAdd.focusRevision.current++;
      }}
    >
      {native && (
        <>
          <ResizeEdge
            direction="West"
            label={t("resizeWidth")}
            onError={setError}
            onReset={() => {
              const next = { ...settings, width: 340 };
              setSettings(next);
              void saveSettings(next).catch((error) => setError(String(error)));
            }}
          />
          <ResizeEdge
            direction="South"
            label={t("resizeHeight")}
            onError={setError}
            onReset={() => {
              const next = { ...settings, height: 680 };
              setSettings(next);
              void saveSettings(next).catch((error) => setError(String(error)));
            }}
          />
        </>
      )}

      {taskDrag.drag && <DragCard drag={taskDrag.drag} />}
      {pendingDelete && (
        <DeleteConfirmation
          task={pendingDelete}
          language={settings.language}
          disabled={!connection.online || saving}
          cancelRef={deleteCancel}
          onConfirm={(task) => void confirmDelete(task)}
          onCancel={closeDelete}
        />
      )}
      {pendingReschedule && (
        <RescheduleDialog tasks={[pendingReschedule.task]} date={pendingReschedule.date} dateLocked={pendingReschedule.locked}
          language={settings.language} disabled={saving || !connection.online} onCancel={() => setPendingReschedule(null)}
          onConfirm={async (date, mode) => {
            const before = pendingReschedule.task;
            const { task: after } = await taskCommands.reschedule(before, date, mode);
            notify({ message: p.movedTo(date), undo: rescheduleUndo(before, after) });
            setPendingReschedule(null);
            void refresh();
          }} />
      )}
      {pendingMove && (
        <PastDeadlineConfirmation
          move={pendingMove}
          language={settings.language}
          today={board?.context.today}
          onConfirm={() =>
            void run(async () => {
              const result = await client.moveTask(
                pendingMove.id,
                { ...pendingMove.input, allowPastDeadline: true },
                { idempotencyKey: crypto.randomUUID() },
              );
              announceMove(pendingMove.input, result.undoToken);
              setPendingMove(null);
            })
          }
          onCancel={() => setPendingMove(null)}
        />
      )}
      <PanelHeader
        route={route}
        view={view}
        onView={setView}
        reduced={!!reduced}
        revealRef={headerReveal}
        language={settings.language}
        commandKey={settings.commandKey}
        board={board}
        count={count}
        completed={completed}
        pinned={panelPinned}
        notice={!windowsHome && route === "list" && health.banner ? (
          <NotificationBadge banner={health.banner} busy={health.busy} reduced={!!reduced}
            language={settings.language} placement="down" onAction={(type) => void health.run(type)} />
        ) : null}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((value) => !value)}
        editingPeriodic={!!periodicDraft.original}
        editingTask={!!selected}
        connection={connection}
        retrying={retrying}
        onRetry={() => {
          setRetrying(true);
          void reconnect().catch((error) => setError(String(error))).finally(() => setRetrying(false));
        }}
        onBack={back}
        onNavigate={navigate}
        onError={setError}
      />
      <AnimatePresence>
      {menuOpen && (
        <PanelHeaderMenu
          key="menu"
          reduced={!!reduced}
          language={settings.language}
          online={connection.online}
          pinned={panelPinned}
          onTogglePin={() => setPanelPinned((value) => !value)}
          onOpenCalendar={() => {
            setQuickDate(board?.context.today);
            navigate("calendar");
          }}
          onClose={() => setMenuOpen(false)}
          onKeyCard={() => setKeyCard(true)}
          onNewTask={() => edit()}
          onNewPeriodic={() => editPeriodic()}
          onNavigate={navigate}
          onRefresh={() => void refresh()}
          onNotify={notify}
          onError={setError}
        />
      )}
      </AnimatePresence>
      <div className="page-stage">
        <AnimatePresence initial={false}>
          <RouteSurface
            key={route}
            reduced={!!reduced}
            depth={history.current.length}
            reveal={route === "list" ? undefined : pageReveal}
          >
            <PageBoundary language={settings.language}>
            <Suspense fallback={<p role="status" className="tool-status">{t("loading")}</p>}>
            {isTool(route) && (board ? <Toolbox tool={route} board={board} task={selected} language={settings.language}
              openTask={openTask} startFocus={startFocus} refresh={refresh} initialText={captureSeed.text}
              onTool={name => name === "capture" ? beginCapture("") : navigate(name)}
              onDone={() => {
                if (captureSeed.quick) { quickAdd.clear(); quickAdd.request.current.edited(); }
                setCaptureSeed({ text: "", quick: false });
                back();
              }} /> : <NotFoundPage language={settings.language} loading onBack={back} />)}
            {(route === "list" || route === "calendar") && (
              <>
                {route === "calendar" && (
                  <CalendarPage
                    language={settings.language}
                    online={connection.online}
                    eventRevision={eventRevision}
                    state={calendarState}
                    setState={setCalendarState}
                    activeTasks={board?.all ?? []}
                    today={
                      board?.context.today ??
                      new Date().toISOString().slice(0, 10)
                    }
                    onQuickDate={setQuickDate}
                    onNotify={notify}
                    onConflict={() => void refresh()}
                    onOpen={openTask}
                    onMenu={openTaskMenu}
                    onComplete={async (task) => {
                      return complete(task, true);
                    }}
                    onError={setError}
                  />
                )}
                {windowsHome && quickForm}
                {route === "list" && (
                  <motion.div layoutScroll className="list-scroll" ref={listScroll}>
                    {moving && (
                      <div className="list-hint" role="status">
                        {t("savingMove")}
                      </div>
                    )}
                    {board && welcomeDue(board) && (
                      <Welcome
                        board={board}
                        language={settings.language}
                        disabled={!connection.online || saving}
                        onFocusInput={() => quickAdd.input.current?.focus()}
                        onRemind={(task, at) => run(() => client.updateTask(task.id, { expectedVersion: latestOf(boardRef.current, task).version, reminderAt: at }))}
                        onFinish={() => setWelcomeMark((value) => value + 1)}
                      />
                    )}
                    {!!board?.review?.length && (
                      <AgentReview
                        tasks={board.review}
                        language={settings.language}
                        today={board.context.today}
                        disabled={!connection.online || saving}
                        reduced={!!reduced}
                        onOpen={openTask}
                        onKeep={(task) => void run(() => client.acceptTask(task.id))}
                        onDiscard={(task) => void run(async () => {
                          await client.deleteTask(task.id, { expectedVersion: task.version });
                          notify({ message: translate(settings.language)("movedToTrash") });
                        })}
                        onKeepAll={() => void run(async () => {
                          for (const task of boardRef.current?.review ?? []) await client.acceptTask(task.id);
                        })}
                      />
                    )}
                    <PanelNext
                      next={next}
                      show={!!showNext}
                      board={board}
                      language={settings.language}
                      online={connection.online}
                      saving={saving}
                      finishing={finishing}
                      reduced={!!reduced}
                      count={count}
                      completed={completed}
                      revealRef={nextReveal}
                      actions={rowActions}
                    />
                    <PanelTaskList
                      view={view}
                      viewDirection={viewDirection}
                      board={board}
                      groups={groups}
                      visibleCount={visibleCount}
                      hasNext={!!next}
                      completed={completed}
                      search={search}
                      onSearch={setSearch}
                      completedExpanded={completedExpanded}
                      onToggleCompleted={() => setCompletedExpanded((value) => !value)}
                      language={settings.language}
                      online={connection.online}
                      saving={saving}
                      finishing={finishing}
                      reduced={!!reduced}
                      windowsHome={windowsHome}
                      drag={taskDrag.drag}
                      onDrag={taskDrag.begin}
                      revealRef={listReveal}
                      run={run}
                      notify={notify}
                      onFocusQuickAdd={() => quickAdd.input.current?.focus()}
                      onViewCompleted={() => navigate("completed")}
                      triageOffer={triageOffer ? leftovers(board).length : 0}
                      onTriage={(kind) => setTriage({ kind, tasks: kind === "morning" ? leftovers(board) : overdueTasks(board) })}
                      onTriageAllToday={() => void allLeftoversToday()}
                      onTriageDismiss={() => finishTriage("morning", 0)}
                      todayLayout={todayLayout}
                      onTodayLayout={chooseTodayLayout}
                      onSchedule={scheduleAt}
                      onResize={(task, minutes) => run(async () => {
                        await client.updateTask(task.id, { expectedVersion: latestOf(boardRef.current, task).version, estimateMinutes: minutes });
                        notify({ message: phrases(settings.language).estimateSet(minutes) });
                      })}
                      actions={rowActions}
                    />
                  </motion.div>
                )}
                {!windowsHome && quickForm}
                {windowsHome && (
                  <footer className="desktop-controls">
                    <EdgePreviewButton settings={settings} disabled={saving} onEnable={async () => {
                      const next = { ...settings, notchEnabled: true };
                      await saveSettings(next);
                      setSettings(next);
                    }} />
                    <button type="button" onClick={() => navigate("reminders")}>
                      <Icon name="bell" size={16} />{t("remindersCenter")}
                    </button>
                    {health.banner && (
                      <NotificationBadge banner={health.banner} busy={health.busy} reduced={!!reduced}
                        language={settings.language} placement="up" onAction={(type) => void health.run(type)} />
                    )}
                  </footer>
                )}
              </>
            )}
            {route === "completed" && (
              <CompletedPage
                language={settings.language}
                online={connection.online}
                eventRevision={eventRevision}
                today={board?.context.today}
                timezone={board?.context.timezone}
                query={completedQuery}
                onQuery={setCompletedQuery}
                onOpen={openTask}
                onMenu={openTaskMenu}
                onComplete={async (task) => {
                  return complete(task, true);
                }}
                onError={setError}
              />
            )}
            {route === "periodic" && (
              <PeriodicPage
                language={settings.language}
                online={connection.online}
                rules={rules}
                selectedId={periodicSelected?.id}
                loadError={runtimeError}
                onError={setError}
                onChanged={refresh}
                onEdit={editPeriodic}
              />
            )}
            {route === "periodicForm" && (
              <PeriodicForm
                key={formSession}
                initial={periodicDraft}
                language={settings.language}
                online={connection.online}
                onChange={(value) => {
                  periodicDrafts.current.set(
                    periodicSelected?.id ?? "new",
                    value,
                  );
                  if (
                    activePage.current.route === "periodicForm" &&
                    activePage.current.session === formSession
                  )
                    setPeriodicDraft(value);
                }}
                onSaved={(rule, submitted) => {
                  const key = submitted.original?.id ?? "new",
                    latest = periodicDrafts.current.get(key) ?? submitted;
                  const sameSession = latest.sessionId === submitted.sessionId;
                  const retained =
                    sameSession && latest.key !== submitted.key
                      ? { ...latest, original: rule, key: crypto.randomUUID() }
                      : undefined;
                  if (sameSession) {
                    periodicDrafts.current.delete(key);
                    if (retained) periodicDrafts.current.set(rule.id, retained);
                  }
                  if (
                    activePage.current.route === "periodicForm" &&
                    activePage.current.session === formSession
                  ) {
                    setPeriodicSelected(rule);
                    if (retained) setPeriodicDraft(retained);
                    else {
                      history.current.pop();
                      setRoute("periodic");
                    }
                  } else if (
                    activePage.current.route === "periodicForm" &&
                    sameSession
                  ) {
                    const rebased = retained ?? {
                      ...newPeriodicDraft(rule, settings.language),
                      sessionId: submitted.sessionId,
                    };
                    setPeriodicDraft((current) =>
                      current.sessionId === submitted.sessionId
                        ? rebased
                        : current,
                    );
                    setPeriodicSelected((current) =>
                      current?.id === rule.id ? rule : current,
                    );
                  }
                  void refresh();
                }}
              />
            )}
            {route === "detail" && !selected && (
              <NotFoundPage language={settings.language} loading={!board} onBack={back} />
            )}
            {route === "detail" && selected && (
              <Detail
                key={selected.id}
                windows={platform === "windows"}
                task={selected}
                onTools={task => { navigate("tools"); setSelected(task); }}
                onFocus={startFocus}
                language={settings.language}
                today={board?.context.today ?? calendarState.anchor}
                online={connection.online}
                busy={saving || finishing.has(selected.id)}
                eventRevision={eventRevision}
                onEdit={edit}
                onComplete={complete}
                onNotify={notify}
                onUpdated={(task) =>
                  setSelected((current) =>
                    current?.id === task.id ? task : current,
                  )
                }
                onDeleted={back}
                onRequestDelete={(task) => {
                  deleteTrigger.current = document.querySelector<HTMLElement>(".detail-more summary");
                  setPendingDelete(task);
                }}
                onChanged={refresh}
                onError={setError}
              />
            )}
            {route === "form" && (
              <Composer
                key={formSession}
                task={draft.original ?? selected}
                initial={draft}
                language={settings.language}
                online={connection.online}
                today={board?.context.today ?? calendarState.anchor}
                onChange={(value) => {
                  const key = selected?.id ?? "new";
                  drafts.current.set(key, value);
                  if (
                    activePage.current.route === "form" &&
                    activePage.current.session === formSession
                  )
                    setDraft(value);
                }}
                onSaved={(task, submitted) => {
                  notify({
                    message: submitted.original
                      ? t("saved")
                      : submitted.repeat !== "none"
                        ? t("repeatingCreated")
                        : p.addedTask(task.title),
                  });
                  const key = submitted.original?.id ?? "new";
                  const cached = drafts.current.get(key);
                  const ownDraft =
                    !cached || cached.sessionId === submitted.sessionId;
                  const retained = ownDraft
                    ? afterSave(cached ?? submitted, submitted, task)
                    : undefined;
                  if (ownDraft) {
                    if (retained) {
                      drafts.current.delete(key);
                      drafts.current.set(task.id, retained);
                    } else drafts.current.delete(key);
                  }
                  if (
                    activePage.current.route === "form" &&
                    activePage.current.session === formSession
                  ) {
                    setSelected(task);
                    if (retained) setDraft(retained);
                    else {
                      const previous = history.current.pop();
                      setRoute(
                        submitted.original
                          ? "detail"
                          : (previous?.route ?? "list"),
                      );
                      quickAdd.clear();
                    }
                  } else if (activePage.current.route === "form" && ownDraft) {
                    // Reopening the same logical draft creates a new mounted form. Its own earlier
                    // save still advances the version, without closing the reopened editor.
                    const rebased = retained ?? {
                      ...newDraft(task),
                      sessionId: submitted.sessionId,
                    };
                    setDraft((current) =>
                      current.sessionId === submitted.sessionId
                        ? rebased
                        : current,
                    );
                    setSelected((current) =>
                      current?.id === task.id ? task : current,
                    );
                  }
                  void refresh();
                }}
              />
            )}
            {route === "settings" && (
              <SettingsPage
                settings={settings}
                setSettings={setSettings}
                online={connection.online}
                onError={setError}
                onReconnect={reconnect}
              />
            )}
            </Suspense>
            </PageBoundary>
          </RouteSurface>
        </AnimatePresence>
      </div>
      <AnimatePresence>
        {dayClear && board && (
          <DayClear key="clear" completed={board.today.completed.length} language={settings.language} reduced={!!reduced}
            onDone={() => setDayClear(false)} />
        )}
      </AnimatePresence>
      <AnimatePresence>
        {keyCard && <KeyCard key="keys" language={settings.language} onClose={() => setKeyCard(false)} />}
      </AnimatePresence>
      <AnimatePresence>
        {triage && board && (
          <TriageDeck
            key={triage.kind}
            tasks={triage.tasks}
            today={board.context.today}
            language={settings.language}
            reduced={!!reduced}
            title={triage.kind === "morning"
              ? translate(settings.language)("triageMorningTitle")
              : translate(settings.language)("triageOverdueTitle")}
            onChoose={chooseTriage}
            onClose={(handled) => finishTriage(triage.kind, handled)}
          />
        )}
      </AnimatePresence>
      <PanelToast
        toast={toast}
        route={route}
        reduced={!!reduced}
        language={settings.language}
        undoDisabled={!connection.online || saving || !!taskDrag.drag}
        onUndo={(action) => void undoAction(action)}
        onDismiss={dismiss}
      />
      {contextMenu.node}
    </main>
  );
}

