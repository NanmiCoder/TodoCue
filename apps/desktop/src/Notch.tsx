import { useReducedMotion } from "./useReducedMotion.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "motion/react";
import type { RuntimeEvent, Task } from "@todocue/shared";
import { listen } from "@tauri-apps/api/event";
import {
  client,
  defaults,
  initialNotchMetrics,
  loadSettings,
  loadNotchMetrics,
  type NotchMetrics,
  native,
  platform,
  openPanel,
  openTaskComposer,
  canShowNotch,
  presentNotch,
  revealTask,
  updateTray,
  type DesktopSettings,
} from "./bridge.js";
import {
  CueStack,
  visibleCues,
  taskCue,
  canPresentPeriodic,
  periodicActive,
  shouldCollapseQuickLook,
  shouldCollapseForPanel,
  shouldDeferArrival,
  freezeJoins,
  foldsStack,
  taskCountdown,
  STACK_MAX_HEIGHT,
  QUICK_LOOK_MAX_HEIGHT,
  STACK_RETURN_DELAY,
  PULSE_INTERVAL,
  menuWindowHeight,
  rememberPin,
  deferredAfterExpand,
  periodicRenderGate,
  PERIODIC_RENDER_STEP,
  ActionGate,
  errorFeedback,
  isLostClaim,
  NOTCH_ERROR_MS,
  type PinMemory,
  type PointerSample,
  type QuickLookClose,
  type Cue,
} from "./model.js";
import { rescheduleUndo } from "./dates.js";
import { taskCommands } from "./taskCommands.js";
import { taskMenuItems, type TaskMenuCommands } from "./taskMenu.js";
import { useContextMenu, type MenuAnchor } from "./ContextMenu.js";
import type { UndoAction } from "./toast.js";
import { phrases, translate } from "./i18n.js";
import { useRuntime } from "./useRuntime.js";
import { dial, motionTokens } from "./tokens.js";
import { isCompositionKey, QuickAddRequest } from "./quickAdd.js";
import { NotchBand } from "./NotchBand.js";
import { useNotchMenu, type MenuFloor, type MenuPin } from "./NotchMenu.js";
import { NotchQuickAdd, NotchQuickLook, type NotchTaskHandlers } from "./NotchQuickLook.js";
import { NotchStack, type CueHandlers } from "./NotchStack.js";
import { NotchSurface } from "./NotchSurface.js";
import { useNotchToast } from "./NotchToast.js";

export function Notch() {
  const stack = useRef(new CueStack());
  const [cues, setCues] = useState<Cue[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [folded, setFolded] = useState(false);
  /** After the quick look closes the stack waits for the shell to shrink before it comes back. */
  const [stackHold, setStackHold] = useState(false);
  const stackHoldRef = useRef(false);
  const [featuredKey, setFeaturedKey] = useState<string | null>(null);
  const [quick, setQuick] = useState("");
  const [saving, setSaving] = useState(false);
  const quickInput = useRef<HTMLInputElement>(null);
  const quickRequest = useRef(new QuickAddRequest());
  const pendingFocus = useRef(false);
  const [focusTick, setFocusTick] = useState(0);
  const quickFocusRevision = useRef(0);
  const actionGate = useRef(new ActionGate());
  const busyCues = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const [featured, setFeatured] = useState(false);
  const [cueHovered, setCueHovered] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notchToast = useNotchToast();
  const toast = notchToast.toast;
  const contextMenu = useContextMenu();
  /** The window must hold an open (or opening) menu; null when there is none. */
  const menuFloor = useRef<MenuFloor | null>(null);
  /** Pin state before the menu opened, restored when it closes; null while no menu is active. */
  const menuPin = useRef<MenuPin | null>(null);
  /** Pin state at the moment of a secondary press, before focusing the row could pin the quick look. */
  const pinBeforePress = useRef<PinMemory | null>(null);
  /** The latest pointer evidence: the host's `notch:pointer` and the page's own enter/leave. */
  const hostPointer = useRef<PointerSample | null>(null);
  const domPointer = useRef<PointerSample | null>(null);
  /** Last pointer position seen by the page: `:hover` lags a frame behind a removed menu. */
  const pointerPos = useRef<{ x: number; y: number } | null>(null);
  const presentNow = useRef<() => Promise<unknown>>(async () => undefined);
  const extentBottom = useRef<number | null>(null);
  extentBottom.current = contextMenu.extent?.bottom ?? null;
  const [deferredCount, setDeferredCount] = useState(0);
  const [pulse, setPulse] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [settings, setSettings] = useState<DesktopSettings>(defaults);
  const [bandHeight, setBandHeight] = useState(initialNotchMetrics.bandHeight);
  const [compactWidth, setCompactWidth] = useState(initialNotchMetrics.compactWidth);
  const [housingWidth, setHousingWidth] = useState(initialNotchMetrics.housingWidth);
  const inFlight = useRef(new Set<string>());
  const content = useRef<HTMLDivElement>(null);
  const hovering = useRef(false),
    deferred = useRef<Cue[]>([]);
  const arrivals = useRef(new Map<string, number>());
  const lastPulse = useRef(Date.now());
  const panelVisible = useRef(false);
  const lastDomPointer = useRef(0);
  /** A DOM enter/leave: remembered for the host fallback to yield to, and for the pointer-outside check. */
  const markDom = (inside: boolean) => {
    const at = Date.now();
    lastDomPointer.current = at;
    domPointer.current = { inside, at };
  };
  const rearmAfterLeave = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const reduced = useReducedMotion();
  const displayState = useRef({
    enabled: settings.notchEnabled,
    expanded,
    hovered: false,
    foreground: true,
  });
  const interaction = useRef({ expanded, pinned });
  interaction.current = { expanded, pinned };
  displayState.current = {
    enabled: settings.notchEnabled,
    expanded,
    hovered: hovering.current,
    foreground: document.visibilityState === "visible",
  };
  const t = translate(settings.language);
  const p = phrases(settings.language);
  stackHoldRef.current = stackHold;
  const stackShown = cues.length > 0 && !folded && !expanded && !stackHold;
  const stackShownRef = useRef(stackShown);
  stackShownRef.current = stackShown;
  /** Rows may leave under the pointer but none may join it (a click aimed at one must not land on another). */
  const joinsFrozen = () => stackShownRef.current && hovering.current;
  function commitCues() {
    const next = stack.current.shown().map((cue) => ({ ...cue }));
    setCues((current) => {
      const merged = joinsFrozen() ? freezeJoins(current, next) : next;
      return JSON.stringify(current) === JSON.stringify(merged) ? current : merged;
    });
  }
  function flushDeferred() {
    if (!deferred.current.length) return;
    setFeaturedKey(deferred.current.at(-1)!.key);
    setFeatured(true);
    deferred.current = [];
    setDeferredCount(0);
    commitCues();
  }
  // Opening the quick look lists every reminder live, so none is still waiting to join the stack.
  useEffect(() => {
    if (!expanded || !deferred.current.length) return;
    deferred.current = deferredAfterExpand(deferred.current, true);
    setDeferredCount(0);
    commitCues();
  }, [expanded]);
  const showToast = notchToast.show;
  /**
   * Closing the quick look hands the screen back to the reminder stack; only the fold button
   * (`fold-button`) puts the stack into the wings.
   */
  function closeQuickLook(reason: QuickLookClose = "outside") {
    clearTimeout(hoverTimer.current);
    clearTimeout(leaveTimer.current);
    pendingFocus.current = false;
    quickFocusRevision.current++;
    rearmAfterLeave.current = hovering.current;
    interaction.current = { expanded: false, pinned: false };
    quickInput.current?.blur();
    setExpanded(false);
    setPinned(false);
    if (foldsStack(reason)) {
      lastPulse.current = Date.now();
      setFolded(true);
    } else {
      setStackHold(true);
      clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => setStackHold(false), STACK_RETURN_DELAY);
    }
  }
  function focusQuickAdd() {
    pendingFocus.current = true;
    interaction.current = { expanded: true, pinned: true };
    clearTimeout(leaveTimer.current);
    setExpanded(true);
    setPinned(true);
    // Already presented: ask the host for the keyboard, then return to the field.
    if (expanded && pinned) {
      quickInput.current?.focus();
      setFocusTick((value) => value + 1);
    }
  }
  /** Opened on purpose from the stack: it stays until Esc or a click outside; the keyboard is left alone. */
  function openQuickLookFromStack() {
    if (!stackShownRef.current) return;
    clearTimeout(hoverTimer.current);
    clearTimeout(leaveTimer.current);
    pendingFocus.current = false;
    interaction.current = { expanded: true, pinned: true };
    setExpanded(true);
    setPinned(true);
  }
  function collapseOutside() {
    if (!shouldCollapseQuickLook("outside", { ...interaction.current, editing: false })) return;
    closeQuickLook("outside");
    hovering.current = false;
    setCueHovered(false);
    flushDeferred();
  }
  const outside = useRef(collapseOutside);
  outside.current = collapseOutside;
  function pointerEnter() {
    if (hovering.current) return;
    hovering.current = true;
    setCueHovered(true);
    clearTimeout(leaveTimer.current);
    if (!expanded && !stackShown && !rearmAfterLeave.current)
      hoverTimer.current = setTimeout(() => {
        // The pointer may have left, or the panel opened, while the delay ran.
        if (hovering.current && !panelVisible.current) setExpanded(true);
      }, platform === "windows" ? Math.max(420, dial.hoverDelay) : dial.hoverDelay);
  }
  function pointerLeave() {
    if (!hovering.current) return;
    hovering.current = false;
    setCueHovered(false);
    rearmAfterLeave.current = false;
    clearTimeout(hoverTimer.current);
    flushDeferred();
    leaveTimer.current = setTimeout(() => {
      if (shouldCollapseQuickLook("leave", { ...interaction.current, editing: document.activeElement === quickInput.current })) closeQuickLook("leave");
    }, dial.leaveDelay);
  }
  const pointer = useRef({ enter: pointerEnter, leave: pointerLeave });
  pointer.current = { enter: pointerEnter, leave: pointerLeave };
  useEffect(() => {
    const track = (event: PointerEvent) => { pointerPos.current = { x: event.clientX, y: event.clientY }; };
    window.addEventListener("pointermove", track, true);
    window.addEventListener("pointerdown", track, true);
    return () => {
      window.removeEventListener("pointermove", track, true);
      window.removeEventListener("pointerdown", track, true);
    };
  }, []);
  useEffect(() => {
    if (native) return;
    const blur = () => outside.current();
    const click = (event: PointerEvent) => {
      // The menu is portaled out of `.notch` but belongs to it: pressing it is not an outside click.
      if (event.target instanceof Element && event.target.closest("[data-context-menu]")) return;
      if (event.target instanceof Node && !document.querySelector(".notch")?.contains(event.target)) outside.current();
    };
    window.addEventListener("blur", blur);
    document.addEventListener("pointerdown", click);
    return () => {
      window.removeEventListener("blur", blur);
      document.removeEventListener("pointerdown", click);
    };
  }, []);
  useEffect(() => {
    let ended = false;
    let stop: (() => void) | undefined;
    const update = (metrics: NotchMetrics) => {
      if (!ended && Number.isFinite(metrics.bandHeight)) setBandHeight(metrics.bandHeight);
      if (!ended && Number.isFinite(metrics.compactWidth)) setCompactWidth(metrics.compactWidth);
      if (!ended && Number.isFinite(metrics.housingWidth)) setHousingWidth(metrics.housingWidth);
    };
    void (async () => {
      if (native) {
        const listener = await listen<NotchMetrics>("notch:metrics", event => update(event.payload));
        if (ended) { listener(); return; }
        stop = listener;
      }
      update(await loadNotchMetrics());
    })().catch(error => { if (!ended) setError(String(error)); });
    return () => { ended = true; stop?.(); };
  }, []);
  function arrival(cue: Omit<Cue, "repeats">) {
    const listed = stack.current.entries.some((item) => item.key === cue.key);
    if (!stack.current.receive(cue)) return;
    arrivals.current.set(cue.key, Date.now());
    setFolded(false);
    setAnnouncement(p.cueReminder(cue.title));
    if (
      shouldDeferArrival({
        stackShown: stackShownRef.current,
        pointerOnStack: hovering.current,
        alreadyListed: listed,
      })
    ) {
      deferred.current.push(stack.current.entries.find((item) => item.key === cue.key)!);
      setDeferredCount(deferred.current.length);
    } else {
      setFeaturedKey(cue.key);
      setFeatured(true);
      commitCues();
    }
  }
  const active = periodicActive;
  const eventHandler = useRef<(event: RuntimeEvent) => void>(() => {});
  const runtime = useRuntime((event) => eventHandler.current(event));
  /** Menus and queued work outlive the render that built them: they read these, never a snapshot. */
  const boardRef = useRef(runtime.board);
  boardRef.current = runtime.board;
  const onlineRef = useRef(runtime.connection.online);
  onlineRef.current = runtime.connection.online;
  const failRef = useRef<(error: unknown) => void>(() => {});
  failRef.current = (error) => {
    const feedback = errorFeedback(error, settings.language);
    setError(feedback.message);
    // Someone else changed it: re-read, so a retry carries the current version.
    if (feedback.refresh) void runtime.refresh();
  };
  const fail = (error: unknown) => failRef.current(error);
  // The error is drawn on whatever cue is up, so one set while the notch was empty would surface on a later cue.
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), NOTCH_ERROR_MS);
    return () => clearTimeout(timer);
  }, [error]);
  eventHandler.current = (event) => {
    if (event.type === "reminder.fired" && event.related?.taskId) {
      void client
        .getTask(event.related.taskId)
        .then(({ task }) => {
          const cue = taskCue(event, task);
          if (cue) arrival(cue);
        })
        .catch(fail);
    }
    if (event.type === "periodic.fired" && event.id) void claim(event.id);
  };
  async function claim(id: string) {
    if (
      !canPresentPeriodic({
        ...displayState.current,
        hovered: hovering.current,
      }) ||
      inFlight.current.has(id)
    )
      return;
    const key = `periodic:${id}`;
    if (!stack.current.reserve(key)) return;
    inFlight.current.add(id);
    try {
      const { reminder: rule } = await client.getPeriodicReminder(id);
      const occurrence = rule.currentOccurrence;
      if (
        !occurrence ||
        occurrence.delivery !== "offered" ||
        !occurrence.offeredAt ||
        Date.now() - Date.parse(occurrence.offeredAt) >= 3000 ||
        !active(rule)
      )
        return;
      const possible = await canShowNotch();
      if (!possible || !canPresentPeriodic({ ...displayState.current, hovered: hovering.current })) return;
      const claim = {
        occurrenceId: occurrence.id,
        round: occurrence.round,
        token: crypto.randomUUID(),
      };
      const { reminder } = await client.claimPeriodic(id, claim);
      if (
        !canPresentPeriodic({
          ...displayState.current,
          hovered: hovering.current,
        })
      ) {
        await client.receiptPeriodic(id, { ...claim, displayed: false });
        return;
      }
      // The quick look may have just closed: the stack then comes back after a short hold.
      const heldAtArrival = stackHoldRef.current;
      arrival({
        key: `periodic:${id}`,
        id: `${occurrence.id}:${occurrence.round}`,
        title: rule.title,
        periodic: reminder,
        receivedAt: Date.now(),
      });
      // The DOM has painted before acknowledging successful display to the runtime.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const isRendered = () =>
        !!content.current?.querySelector(`[data-cue-id="${occurrence.id}:${occurrence.round}"]`);
      let rendered = isRendered();
      // During the hold there is nothing to paint yet. Wait for the stack instead of reporting a
      // failure, which would drop a reminder the person never got to see.
      for (
        let waited = 0;
        periodicRenderGate({ rendered, held: heldAtArrival || stackHoldRef.current, waited }) === "wait" &&
        canPresentPeriodic({ ...displayState.current, hovered: hovering.current });
        waited += PERIODIC_RENDER_STEP
      ) {
        await new Promise((resolve) => setTimeout(resolve, PERIODIC_RENDER_STEP));
        rendered = isRendered();
      }
      const displayed =
        rendered &&
        canPresentPeriodic({
          ...displayState.current,
          hovered: hovering.current,
        }) &&
        ((await presentNotch({
          width: 460,
          height: Math.min(content.current?.scrollHeight ?? 190, STACK_MAX_HEIGHT),
          expanded: false,
          pinned: false,
          stack: true,
        })) ||
          // The host also answers false when a newer resize (the row growing in) took over the
          // animation; the window is still showing it then. Only a notch that cannot show counts.
          ((await canShowNotch()) && isRendered()));
      await client.receiptPeriodic(id, { ...claim, displayed });
      if (!displayed) {
        stack.current.entries = stack.current.entries.filter(
          (cue) => cue.id !== `${occurrence.id}:${occurrence.round}`,
        );
        commitCues();
      }
    } catch (error) {
      if (!isLostClaim(error)) fail(error);
    } finally {
      inFlight.current.delete(id);
      stack.current.release(key);
    }
  }
  useEffect(() => {
    void loadSettings().then(setSettings);
    let stop: (() => void) | undefined;
    let ended = false;
    if (native)
      void Promise.all([
        listen<DesktopSettings>("settings:changed", (event) =>
          setSettings(event.payload),
        ),
        // The panel opened (or the space changed): only an open quick look closes, and the
        // reminder stack stays where it is.
        listen("notch:collapse", () => {
          if (shouldCollapseForPanel(interaction.current)) closeQuickLook("panel-opened");
        }),
        listen("notch:outside", () => outside.current()),
        listen("notch:focus", () => {
          if (interaction.current.expanded && pendingFocus.current) quickInput.current?.focus();
        }),
        // Host-side pointer position: a fallback for when the WebView gets no mouse events
        // (the app is not active). DOM events win while they are arriving.
        listen<{ inside: boolean }>("notch:pointer", (event) => {
          hostPointer.current = { inside: event.payload.inside, at: Date.now() };
          if (Date.now() - lastDomPointer.current < 300) return;
          if (event.payload.inside) pointer.current.enter();
          else pointer.current.leave();
        }),
        listen<{ visible: boolean }>("panel:visibility", (event) => {
          panelVisible.current = event.payload.visible;
        }),
        listen("tray:reconnect", () => void runtime.refresh()),
      ]).then((stops) => {
        const dispose = () => stops.forEach((stop) => stop());
        if (ended) dispose();
        else stop = dispose;
      });
    return () => {
      ended = true;
      stop?.();
      clearTimeout(hoverTimer.current);
      clearTimeout(leaveTimer.current);
      clearTimeout(holdTimer.current);
    };
  }, []);
  useEffect(() => {
    if (native) void invoke<boolean>("panel_visible").then((visible) => { panelVisible.current = visible; }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!runtime.board) return;
    stack.current.sync(runtime.board.all, runtime.rules);
    for (const rule of runtime.rules) {
      const occurrence = rule.currentOccurrence;
      if (
        occurrence?.delivery === "displayed" &&
        occurrence.result === "pending" &&
        rule.enabled &&
        active(rule) &&
        !rule.state.startsWith("paused")
      ) {
        stack.current.receive({
          key: `periodic:${rule.id}`,
          id: `${occurrence.id}:${occurrence.round}`,
          title: rule.title,
          periodic: rule,
          receivedAt: Date.now(),
        });
      }
    }
    commitCues();
  }, [runtime.board, runtime.rules]);
  useEffect(() => {
    if (platform === "windows" && !expanded && !cues.length && !deferredCount) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      stack.current.sync(runtime.board?.all ?? [], runtime.rules);
      commitCues();
      setNow(Date.now());
      // A folded stack breathes once in a while so it does not become wallpaper.
      if (
        platform !== "windows" && !stackShownRef.current &&
        !interaction.current.expanded &&
        stack.current.shown().length > 0 &&
        Date.now() - lastPulse.current >= PULSE_INTERVAL
      ) {
        lastPulse.current = Date.now();
        setPulse((value) => value + 1);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [runtime.board, runtime.rules, expanded, cues.length, deferredCount]);
  useEffect(() => {
    if (!featured || cueHovered || busyKeys.size > 0) return;
    const timer = setTimeout(() => setFeatured(false), dial.featureDuration);
    return () => clearTimeout(timer);
  }, [featured, featuredKey, cueHovered, busyKeys.size, cues.find((cue) => cue.key === featuredKey)?.id]);
  const stackCues = visibleCues(cues, featured ? featuredKey : null);
  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    let active = true;
    // Keyboard input must work while the shell is growing, before it reaches full size.
    if (expanded && pendingFocus.current) quickInput.current?.focus();
    const resize = () => {
      const width = expanded ? 560 : stackShown ? 460 : settings.notchPlacement === "top" ? compactWidth : 88;
      // An open context menu is part of the window: it grows to hold it, then shrinks back.
      const height = expanded
        ? menuWindowHeight({
            content: node.scrollHeight,
            cap: QUICK_LOOK_MAX_HEIGHT,
            menu: menuFloor.current,
            extentBottom: extentBottom.current,
          })
        : stackShown
          ? Math.min(node.scrollHeight, STACK_MAX_HEIGHT)
          : bandHeight;
      return presentNotch({
        width,
        height,
        expanded,
        pinned,
        stack: stackShown,
        focus: expanded && pendingFocus.current,
      }).then((presented) => {
        // AX/DOM elements can exist before the native window has grown around them.
        if (active && presented && interaction.current.expanded && pendingFocus.current) {
          pendingFocus.current = false;
          if (!document.hasFocus()) quickInput.current?.blur();
          if (document.activeElement !== quickInput.current || !document.hasFocus()) quickInput.current?.focus();
        }
        return presented;
      }).catch((error) => { if (active) fail(error); });
    };
    presentNow.current = async () => resize();
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => { active = false; observer.disconnect(); };
  }, [expanded, pinned, stackShown, featured, cues, settings, bandHeight, compactWidth, focusTick, toast, deferredCount, contextMenu.extent]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isCompositionKey(event)) {
        event.preventDefault();
        if (quick) { quickRequest.current.edited(); setQuick(""); }
        // A draft goes first; then the quick look closes and the reminders stay.
        else if (interaction.current.expanded) closeQuickLook("escape");
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [quick]);
  async function answer(
    cue: Cue,
    action: "complete" | "snooze" | "pause_today",
  ) {
    if (!runtime.connection.online || busyCues.current.has(cue.key)) return;
    busyCues.current.add(cue.key);
    setBusyKeys(new Set(busyCues.current));
    try {
      if (action === "complete")
        await new Promise((resolve) =>
          setTimeout(resolve, reduced ? 120 : 420),
        );
      if (cue.task) {
        if (action === "complete")
          await client.completeTask(cue.task.id, {
            expectedVersion: cue.task.version,
          });
        else
          await client.snoozeTask(cue.task.id, {
            expectedVersion: cue.task.version,
            minutes: 10,
          });
      } else if (cue.periodic)
        await client.periodicAction(cue.periodic.id, {
          action,
          expectedVersion: cue.periodic.version,
          occurrenceId: cue.periodic.currentOccurrenceId ?? undefined,
          round: cue.periodic.currentOccurrence?.round,
          minutes: action === "snooze" ? 10 : undefined,
        });
      stack.current.entries = stack.current.entries.filter(
        (item) => item.key !== cue.key,
      );
      commitCues();
      await runtime.refresh();
    } catch (error) {
      fail(error);
    } finally {
      busyCues.current.delete(cue.key);
      setBusyKeys(new Set(busyCues.current));
    }
  }
  const next = runtime.board?.next.next?.task;
  const rows =
    runtime.board?.today.items
      .filter((item) => item.task.id !== next?.id)
      .slice(0, 5) ?? [];
  async function performAction(action: () => Promise<unknown>) {
    setSaving(true);
    setError(null);
    try {
      await action();
      await runtime.refresh();
    } catch (error) {
      fail(error);
    } finally {
      setSaving(false);
    }
  }
  /** A click: dropped while another write is in flight (its control is disabled anyway). */
  async function taskAction(action: () => Promise<unknown>) {
    if (!onlineRef.current) return;
    await actionGate.current.run(() => performAction(action));
  }
  const remaining = runtime.board?.today.remaining ?? 0;
  const nextTitle = next?.title ?? null;
  const nextId = next?.id ?? null;
  const online = runtime.connection.online;
  useEffect(() => {
    if (!native || platform === "windows") return;
    void updateTray({
      language: settings.language,
      remaining,
      online,
      nextTitle,
      nextId,
    }).catch(() => {});
  }, [settings.language, remaining, online, nextTitle, nextId]);
  const tomorrow = () => {
    const today = boardRef.current?.context.today;
    if (!today) throw new Error("The board has not loaded yet");
    return today;
  };
  /** The freshest copy of a task, read when the action runs (a menu may have been open for a while). */
  const latest = (task: Task) => boardRef.current?.all.find((item) => item.id === task.id) ?? task;
  async function completeWithFeedback(given: Task, beat = true) {
    if (beat) await new Promise((resolve) => setTimeout(resolve, reduced ? 120 : 420));
    const task = latest(given);
    const { task: after } = await client.completeTask(task.id, { expectedVersion: task.version });
    showToast({
      message: p.completedTask(task.title),
      undo: { kind: "reopen", taskId: task.id, version: after.version },
    });
  }
  async function snoozeWithFeedback(task: Task) {
    await taskCommands.snooze(latest(task));
    showToast({ message: t("notchSnoozed") });
  }
  /** The deadline may move with the plan, so the undo restores both. */
  async function tomorrowWithFeedback(task: Task) {
    const before = latest(task);
    const { task: after } = await taskCommands.tomorrow(before, tomorrow());
    showToast({ message: t("rescheduledTomorrow"), undo: rescheduleUndo(before, after) });
  }
  function undoToast(action: UndoAction) {
    notchToast.take();
    if (!onlineRef.current) return;
    // An undo is never dropped because the action it undoes is still refreshing: it waits its turn.
    void actionGate.current.whenIdle(() => performAction(async () => {
      if (action.kind === "reopen") await client.reopenTask(action.taskId, { expectedVersion: action.version });
      else if (action.kind === "reschedule") await taskCommands.undoReschedule(action);
    }));
  }
  // The row menu: the panel's items, run here. "Edit…" and "Delete…" need the panel, which opens
  // on the form or on the confirmation (deleting is permanent, so it always asks first).
  const menuCommands: TaskMenuCommands = {
    complete: (task) => void taskAction(() => completeWithFeedback(latest(task), false)),
    snooze: (task) => void taskAction(() => snoozeWithFeedback(task)),
    tomorrow: (task) => void taskAction(() => tomorrowWithFeedback(task)),
    edit: (task) => void revealTask(task.id, "edit").catch(fail),
    cancel: (task) => void taskAction(() => taskCommands.cancel(latest(task))),
    skip: (task) => void taskAction(() => taskCommands.skip(latest(task))),
    reopen: (task) => void taskAction(() => taskCommands.reopen(latest(task))),
    requestDelete: (task) => void revealTask(task.id, "delete").catch(fail),
  };
  const menu = useNotchMenu({
    contextMenu,
    floor: menuFloor,
    pin: menuPin,
    pinBeforePress,
    interaction,
    leaveTimer,
    presentNow,
    setPinned,
    setFocusTick,
    pointerPos,
    hostPointer,
    domPointer,
    hovering,
    markDom,
    pointer,
    closeQuickLook,
    quickInput,
    expanded,
    online,
  });
  function openTaskMenu(task: Task, anchor: MenuAnchor) {
    const items = taskMenuItems(task, { language: settings.language, online, busy: saving, commands: menuCommands });
    return menu.openTaskMenu(task, anchor, items);
  }
  const cueHandlers: CueHandlers = {
    now,
    online,
    busyKeys,
    arrivedAt: (cue) => arrivals.current.get(cue.key) ?? cue.receivedAt,
    onOpen: (cue) => cue.task ? void revealTask(cue.task.id) : void openPanel(),
    onAnswer: (cue, action) => void answer(cue, action),
  };
  const taskHandlers: NotchTaskHandlers = {
    open: (task) => void revealTask(task.id),
    menu: (task, anchor) => void openTaskMenu(task, anchor),
    complete: (task) => void taskAction(() => completeWithFeedback(latest(task))),
    completeRow: async (task) => {
      try {
        await completeWithFeedback(latest(task), false);
        await runtime.refresh();
      } catch (error) {
        fail(error);
        return false;
      }
    },
    snooze: (task) => void taskAction(() => snoozeWithFeedback(task)),
    tomorrow: (task) => void taskAction(() => tomorrowWithFeedback(task)),
  };
  const countdown = next ? taskCountdown(next, now, settings.language) : null;
  const nextReason = runtime.board?.next.next?.group === "overdue" ? t("overdue")
    : runtime.board?.next.next?.group === "due_today" ? t("must")
    : runtime.board?.next.next?.group === "scheduled_reached" ? t("plannedTimeReached")
    : t("unscheduled");
  return (
    <motion.main
      className={`notch notch-${settings.notchPlacement} ${expanded || stackShown ? "notch-open" : ""}`}
      animate={{
        borderTopLeftRadius: settings.notchPlacement === "right" ? (expanded || stackShown ? 24 : 12) : 0,
        borderTopRightRadius: settings.notchPlacement === "left" ? (expanded || stackShown ? 24 : 12) : 0,
        borderBottomLeftRadius: settings.notchPlacement === "left" ? 0 : expanded || stackShown ? 24 : 12,
        borderBottomRightRadius: settings.notchPlacement === "right" ? 0 : expanded || stackShown ? 24 : 12,
      }}
      transition={reduced ? { duration: 0.12 } : motionTokens.expand}
      onMouseEnter={() => {
        markDom(true);
        pointer.current.enter();
      }}
      onMouseLeave={() => {
        markDom(false);
        pointer.current.leave();
      }}
    >
      <div
        ref={content}
        style={{ width: expanded ? 560 : stackShown ? 460 : settings.notchPlacement === "top" ? compactWidth : 88 }}
      >
        <NotchBand
          bandHeight={bandHeight}
          placement={settings.notchPlacement}
          housingWidth={housingWidth}
          cues={cues.length}
          remaining={remaining}
          online={online}
          hasBoard={!!runtime.board}
          pulse={pulse}
          reduced={!!reduced}
          language={settings.language}
          onClick={() => (stackShown ? openQuickLookFromStack() : focusQuickAdd())}
        />
        <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
        <AnimatePresence initial={false}>
          {(expanded || stackShown) && (
            <NotchSurface
              mode={expanded ? "quick" : "stack"}
              bandHeight={bandHeight}
              onSecondaryPress={() => { pinBeforePress.current = rememberPin(interaction.current.pinned, Date.now()); }}
              onPlainPress={() => { pinBeforePress.current = null; }}
              reduced={!!reduced}
              onPin={(target) => {
                if (target instanceof Element && !target.closest(".notch-quick-field")) {
                  pendingFocus.current = false;
                  quickFocusRevision.current++;
                }
                // Typing needs the keyboard: ask the host for it only when the field is touched.
                if (target instanceof Element && target.closest(".notch-quick-field")) {
                  pendingFocus.current = true;
                  setFocusTick((value) => value + 1);
                }
                if (expanded && !(target instanceof Element && target.closest("[data-pin-control]"))) {
                  clearTimeout(leaveTimer.current);
                  interaction.current.pinned = true;
                  setPinned(true);
                }
              }}
              key={expanded ? "quick" : "stack"}
            >
              {expanded ? (
                <NotchQuickLook
                  language={settings.language}
                  board={runtime.board}
                  online={online}
                  saving={saving}
                  reduced={!!reduced}
                  toast={toast}
                  onUndo={undoToast}
                  onDismissToast={notchToast.dismiss}
                  pinned={pinned}
                  onTogglePin={() => {
                    const value = !pinned;
                    interaction.current.pinned = value;
                    setPinned(value);
                  }}
                  onNewTask={() => void openTaskComposer()}
                  onReconnect={() => void runtime.refresh()}
                  cues={cues}
                  cueHandlers={cueHandlers}
                  next={next}
                  nextReason={nextReason}
                  countdown={countdown}
                  rows={rows}
                  tasks={taskHandlers}
                  onOpenPanel={() => void openPanel()}
                  quickAdd={
                    <NotchQuickAdd
                      language={settings.language}
                      text={quick}
                      onText={setQuick}
                      inputRef={quickInput}
                      request={quickRequest}
                      focusRevision={quickFocusRevision}
                      today={runtime.board?.context.today}
                      online={runtime.connection.online}
                      saving={saving}
                      busy={() => actionGate.current.busy}
                      stillOpen={() => interaction.current.expanded}
                      taskAction={taskAction}
                      onFocusQuickAdd={focusQuickAdd}
                      onFieldFocus={() => {
                        if (!pinned) pendingFocus.current = true;
                        setPinned(true);
                      }}
                      onOpenPanel={() => void openPanel()}
                    />
                  }
                />
              ) : (
                <NotchStack
                  cues={cues}
                  stackCues={stackCues}
                  featuredKey={featuredKey}
                  featured={featured}
                  deferredCount={deferredCount}
                  language={settings.language}
                  handlers={cueHandlers}
                  onOpenQuickLook={openQuickLookFromStack}
                  onFold={() => closeQuickLook("fold-button")}
                />
              )}
              {error && (
                <p role="alert" className="error">
                  {error}
                </p>
              )}
            </NotchSurface>
          )}
        </AnimatePresence>
      </div>
      {contextMenu.node}
    </motion.main>
  );
}

