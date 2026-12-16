import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { motion } from "motion/react";
import { motionTokens } from "./tokens.js";
import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { menuTriggers, type MenuAnchor } from "./ContextMenu.js";
import { Icon } from "./icons.js";
import { dayLoad, durationLabel, snap, todayTimeline, type TimelineBlock } from "./timeline.js";

/** Height of one hour on the line, in CSS pixels. */
const HOUR = 52;
/** A press that moves less than this is a click, not a drag. */
const DRAG_SLOP = 4;

interface Drag {
  task: Task;
  /** Minutes between the block's start and the pointer, so a moved block does not jump. */
  grab: number;
  startX: number;
  startY: number;
  moved: boolean;
  /** Snapped minute under the pointer while it is over the line, else null. */
  at: number | null;
}

function clock(minutes: number) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * Today as a timeline: timed tasks as blocks at their time (height from the estimate), a live
 * "now" line, the free gaps ahead, and a load bar saying whether the rest of the day fits. Tasks
 * without a time wait in a tray below; drag one onto the line (or move a block) to give it a time.
 */
export function TodayTimeline({ board, language, disabled, reduced, onOpen, onMenu, onComplete, onSchedule, onResize }: {
  board: Board;
  language: string;
  disabled: boolean;
  reduced: boolean;
  onOpen: (task: Task) => void;
  onMenu: (task: Task, anchor: MenuAnchor) => void;
  onComplete: (task: Task) => Promise<unknown>;
  /** Plan `task` at `minutes` after local midnight today. */
  onSchedule: (task: Task, minutes: number) => Promise<unknown>;
  /** Set `task`'s estimate to `minutes` (dragging a block's lower edge). */
  onResize: (task: Task, minutes: number) => Promise<unknown>;
}) {
  const en = language === "en";
  const t = (zh: string, english: string) => (en ? english : zh);
  const [now, setNow] = useState(() => board.context.now);
  useEffect(() => {
    setNow(board.context.now);
    // The runtime's clock plus the time since: the line moves between board refreshes.
    const base = Date.parse(board.context.now) - Date.now();
    const timer = setInterval(() => setNow(new Date(Date.now() + base).toISOString()), 30_000);
    return () => clearInterval(timer);
  }, [board.context.now]);
  const open = useMemo(() => board.today.items.map((item) => item.task), [board.today.items]);
  const [showEarlier, setShowEarlier] = useState(false);
  const line = useMemo(() => todayTimeline({
    open, completed: board.today.completed, today: board.context.today, timezone: board.context.timezone, now, showEarlier,
  }), [open, board.today.completed, board.context.today, board.context.timezone, now, showEarlier]);
  const load = useMemo(() => dayLoad(open, line.now, board.context.timezone, board.context.today),
    [open, line.now, board.context.timezone, board.context.today]);
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** A block whose lower edge is being dragged, and where that edge is now. */
  const [stretch, setStretch] = useState<{ task: Task; start: number; end: number } | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const y = (minutes: number) => ((minutes - line.from * 60) / 60) * HOUR;


  /** Pointer coordinates are in rendered pixels, which page zoom scales: measure the hour. */
  const renderedHour = (rect: DOMRect) => rect.height / Math.max(1, line.to - line.from);
  const minuteAt = (clientY: number, grab: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect) return null;
    const minutes = line.from * 60 + ((clientY - rect.top) / renderedHour(rect)) * 60 - grab;
    return Math.max(line.from * 60, Math.min(line.to * 60 - 15, snap(minutes)));
  };
  const overTrack = (clientX: number, clientY: number) => {
    const rect = track.current?.getBoundingClientRect();
    return !!rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top - 8 && clientY <= rect.bottom + 8;
  };

  /** Start a press on `task`; `start` is its block's start, so a moved block keeps its grip. */
  const begin = (task: Task, start: number | null) => (event: ReactPointerEvent<HTMLElement>) => {
    if (disabled || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const rect = track.current?.getBoundingClientRect();
    const grab = start !== null && rect ? line.from * 60 + ((event.clientY - rect.top) / renderedHour(rect)) * 60 - start : 0;
    setDrag({ task, grab, startX: event.clientX, startY: event.clientY, moved: false, at: null });
  };
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const current = dragRef.current;
    if (!current) return;
    const moved = current.moved || Math.hypot(event.clientX - current.startX, event.clientY - current.startY) > DRAG_SLOP;
    if (!moved) return;
    const at = overTrack(event.clientX, event.clientY) ? minuteAt(event.clientY, current.grab) : null;
    if (!current.moved || at !== current.at) setDrag({ ...current, moved, at });
  };
  const end = (event: ReactPointerEvent<HTMLElement>) => {
    const current = dragRef.current;
    setDrag(null);
    if (!current) return;
    if (!current.moved) {
      onOpen(current.task);
      return;
    }
    const at = overTrack(event.clientX, event.clientY) ? minuteAt(event.clientY, current.grab) : null;
    if (at !== null) void onSchedule(current.task, at);
  };
  const pointer = { onPointerMove: move, onPointerUp: end, onPointerCancel: () => setDrag(null) };

  const hours = [];
  for (let hour = line.from; hour <= line.to; hour++) hours.push(hour);
  const fill = load.available ? Math.min(1, load.needed / load.available) : load.needed ? 1 : 0;
  const loadText = load.state === "over"
    ? t(`超出 ${durationLabel(load.needed - load.available, language)}`, `${durationLabel(load.needed - load.available, language)} over`)
    : load.state === "tight" ? t("排得很满", "Tightly packed") : t("排得下", "Fits");

  const stretchEdge = (block: TimelineBlock) => ({
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (disabled || block.done || event.button !== 0) return;
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setStretch({ task: block.task, start: block.start, end: block.end });
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (!stretch || stretch.task.id !== block.task.id) return;
      const rect = track.current?.getBoundingClientRect();
      if (!rect) return;
      const edge = snap(line.from * 60 + ((event.clientY - rect.top) / renderedHour(rect)) * 60);
      const end = Math.max(stretch.start + 15, Math.min(24 * 60, edge));
      if (end !== stretch.end) setStretch({ ...stretch, end });
    },
    onPointerUp: () => {
      if (!stretch || stretch.task.id !== block.task.id) return;
      const minutes = stretch.end - stretch.start;
      setStretch(null);
      if (minutes !== block.end - block.start) void onResize(block.task, minutes);
    },
    onPointerCancel: () => setStretch(null),
  });

  const blockView = (block: TimelineBlock) => {
    const stretched = stretch?.task.id === block.task.id ? stretch.end : block.end;
    const top = y(block.start), height = Math.max(26, y(stretched) - top - 2);
    const passed = !block.done && block.end <= line.now;
    const dragging = drag?.moved && drag.task.id === block.task.id;
    return (
      <motion.div
        key={block.task.id}
        data-task-id={block.task.id}
        // A block that moves (a drop, another block's new lane) glides there instead of jumping.
        layout={reduced || stretch?.task.id === block.task.id ? false : "position"}
        transition={motionTokens.settle}
        className={`tl-block ${block.done ? "is-done" : ""} ${passed ? "is-passed" : ""} ${dragging ? "is-dragging" : ""} ${height < 40 ? "is-short" : ""} ${stretch?.task.id === block.task.id ? "is-stretching" : ""}`}
        data-priority={block.task.priority}
        style={{ top, height, left: `calc(${(block.lane / block.lanes) * 100}% + 2px)`, width: `calc(${100 / block.lanes}% - 4px)` }}
        {...menuTriggers((anchor) => onMenu(block.task, anchor))}
      >
        <button
          type="button"
          className="tl-check"
          disabled={disabled || block.done}
          aria-label={t(`完成「${block.task.title}」`, `Complete “${block.task.title}”`)}
          onClick={() => void onComplete(block.task)}
        >
          {block.done && <Icon name="check" size={11} />}
        </button>
        <button
          type="button"
          className="tl-block-body"
          disabled={block.done}
          title={block.task.title}
          onPointerDown={begin(block.task, block.start)}
          {...pointer}
        >
          <span className="tl-block-title">{block.task.title}</span>
          <span className="tl-block-time">{clock(block.start)}–{clock(stretched)}</span>
        </button>
        {!block.done && (
          <span className="tl-resize" role="separator" aria-orientation="horizontal"
            aria-label={t("拖动改变预计时长", "Drag to change the estimate")} {...stretchEdge(block)} />
        )}
        {stretch?.task.id === block.task.id && (
          <span className="tl-resize-badge">{durationLabel(stretch.end - stretch.start, language)}</span>
        )}
      </motion.div>
    );
  };

  return (
    <div className={`today-timeline ${drag?.moved ? "is-dragging" : ""}`}>
      <div className={`tl-load tl-${load.state}`} role="status">
        <div className="tl-load-text">
          <strong>{loadText}</strong>
          <span>
            {t(`还需约 ${durationLabel(load.needed, language)} · 今天还剩 ${durationLabel(load.available, language)}`,
              `About ${durationLabel(load.needed, language)} to do · ${durationLabel(load.available, language)} left today`)}
            {load.unestimated > 0 && t(` · ${load.unestimated} 项未估时`, ` · ${load.unestimated} without estimate`)}
          </span>
        </div>
        <div className="tl-load-bar" aria-hidden="true"><i style={{ width: `${fill * 100}%` }} /></div>
      </div>

      {(line.earlier.length > 0 || showEarlier) && (
        <button type="button" className="tl-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((value) => !value)}>
          <Icon name="chevron" size={10} style={{ transform: showEarlier ? "rotate(-90deg)" : "rotate(90deg)" }} />
          {showEarlier
            ? t("收起更早的时间", "Hide earlier")
            : t(`更早 · ${line.earlier.filter((b) => b.done).length} 项已完成 · ${line.earlier.filter((b) => !b.done).length} 项已过`,
              `Earlier · ${line.earlier.filter((b) => b.done).length} done · ${line.earlier.filter((b) => !b.done).length} passed`)}
        </button>
      )}
      <div className="tl-track" ref={track} style={{ height: (line.to - line.from) * HOUR }}>
        {hours.map((hour) => (
          <div key={hour} className="tl-hour" style={{ top: (hour - line.from) * HOUR }}>
            <span>{clock(hour * 60)}</span>
          </div>
        ))}
        {line.gaps.map((gap) => (
          <div key={gap.start} className="tl-gap" style={{ top: y(gap.start), height: y(gap.end) - y(gap.start) }}>
            <span>{t(`空 ${durationLabel(gap.end - gap.start, language)}`, `${durationLabel(gap.end - gap.start, language)} free`)}</span>
          </div>
        ))}
        <div className="tl-lane">{line.blocks.map(blockView)}</div>
        <div className="tl-now" style={{ top: y(line.now) }} aria-label={t(`现在 ${clock(line.now)}`, `Now ${clock(line.now)}`)}>
          <span>{clock(line.now)}</span>
        </div>
        {drag?.moved && drag.at !== null && (
          <div className="tl-drop" style={{ top: y(drag.at) }}>
            <span>{clock(drag.at)} · {drag.task.title}</span>
          </div>
        )}
      </div>

      <section className="tl-tray" aria-label={t("未定时间", "No time yet")}>
        <h3>
          {t("未定时间", "No time yet")}
          <span>{line.untimed.length}</span>
          {line.untimed.length > 0 && <em>{t("拖到时间线上安排", "Drag onto the line to plan")}</em>}
        </h3>
        {line.untimed.length === 0 ? (
          <p className="tl-tray-empty">{t("今天的事都有时间了。", "Everything today has a time.")}</p>
        ) : (
          <div className="tl-chips">
            {line.untimed.map((task) => (
              <button
                key={task.id}
                data-task-id={task.id}
                type="button"
                className={`tl-chip ${drag?.moved && drag.task.id === task.id ? "is-dragging" : ""}`}
                data-priority={task.priority}
                disabled={disabled}
                title={task.title}
                onPointerDown={begin(task, null)}
                {...pointer}
                {...menuTriggers((anchor) => onMenu(task, anchor))}
              >
                {task.priority !== "none" && <span className="priority-flag" data-level={task.priority}><Icon name="flag" size={10} /></span>}
                <span>{task.title}</span>
                {task.estimateMinutes ? <small>{durationLabel(task.estimateMinutes, language)}</small> : null}
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
