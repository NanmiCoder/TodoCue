import type { Priority } from "@todocue/shared";
import { motion } from "motion/react";
import { RollingNumber } from "./RollingNumber.js";
import { useReducedMotion } from "./useReducedMotion.js";
import { motionTokens } from "./tokens.js";
import { Icon } from "./icons.js";
import { DinggaoGauge } from "./DinggaoGauge.js";
import { shiftDate } from "./dates.js";

type TaskView = "today" | "upcoming" | "all";

interface HomeProps {
  view: TaskView;
  onView: (view: TaskView) => void;
  onCompleted: () => void;
  label: (view: TaskView) => string;
  language: string;
  context?: { now: string; timezone: string };
  count: number;
  completed: number;
}

const viewIcons = { today: "sun", upcoming: "calendar", all: "list" } as const;

export function WindowsHomeHeader({ view, onView, onCompleted, label, language, context, count, completed }: HomeProps) {
  const english = language === "en";
  const reduced = useReducedMotion();
  const today = view === "today";
  const total = completed + count;
  const date = context && new Date(context.now);
  const format = (options: Intl.DateTimeFormatOptions) => date && context
    ? new Intl.DateTimeFormat(language, { ...options, timeZone: context.timezone }).format(date)
    : null;
  const description = view === "upcoming"
    ? english ? "By planned date" : "按计划日期排列"
    : english ? "By project" : "按项目整理";
  return (
    <>
      <div className="win-day">
        <div className="win-date-copy">
          <h1>{today && date ? <time dateTime={context?.now}>
            {format({ month: english ? "short" : "long", day: "numeric" })}
            <span>{format({ weekday: "short" })}</span>
          </time> : label(view)}</h1>
          <p>{context ? (
            <>
              <span>{english ? <><RollingNumber value={count} /> open</> : <><RollingNumber value={count} /> 件待办</>}</span>
              {today ? <button type="button" onClick={onCompleted}
                title={english ? "View completed tasks" : "查看已完成任务"}>
                {english ? <><RollingNumber value={completed} /> done</> : <>已完成 <RollingNumber value={completed} /> 件</>}
                <Icon name="chevron" size={12} />
              </button> : <span>{description}</span>}
            </>
          ) : (english ? "Waiting for tasks…" : "正在连接任务库…")}</p>
        </div>
        {context && <DinggaoGauge count={count} completed={completed} total={today ? total : 0} english={english} />}
      </div>
      <nav className="win-views" aria-label={english ? "Task views" : "任务视图切换"}>
        {(["today", "upcoming", "all"] as const).map(tab => (
          <button type="button" key={tab} aria-current={tab === view ? "page" : undefined}
            onClick={() => onView(tab)}><Icon name={viewIcons[tab]} size={16} />{label(tab)}
            {/* One underline that slides to the chosen view instead of three that blink. */}
            {tab === view && <motion.span className="win-view-line" layoutId={reduced ? undefined : "win-view-line"}
              transition={motionTokens.snap} />}
          </button>
        ))}
      </nav>
    </>
  );
}

export interface QuickOptions {
  tomorrow: boolean;
  priority: Priority;
}

export const defaultQuickOptions: QuickOptions = { tomorrow: false, priority: "none" };

export function quickPlan(today: string, options: QuickOptions) {
  return { scheduledDate: options.tomorrow ? shiftDate(today, 1) : today, priority: options.priority };
}

const priorityChoices = [
  ["none", "优先级", "Priority"], ["low", "低", "Low"],
  ["medium", "重要", "Important"], ["high", "紧急", "Urgent"],
] as const;

export function WindowsQuickOptions({ language, smart, options, onChange }: {
  language: string;
  smart: boolean;
  options: QuickOptions;
  onChange: (options: QuickOptions) => void;
}) {
  const english = language === "en";
  if (smart) return (
    <div className="win-quick-options" role="status">
      <Icon name="calendar" size={15} />
      {english ? "Enter to review the detected details" : "按回车预览识别结果，确认后再添加"}
    </div>
  );
  return (
    <div className="win-quick-options" role="group" aria-label={english ? "Quick task details" : "快速设置"}>
      <button type="button" aria-pressed={!options.tomorrow} onClick={() => onChange({ ...options, tomorrow: false })}>
        {english ? "Today" : "今天"}
      </button>
      <button type="button" aria-pressed={options.tomorrow} onClick={() => onChange({ ...options, tomorrow: true })}>
        {english ? "Tomorrow" : "明天"}
      </button>
      <label data-priority={options.priority}>
        <Icon name="flag" size={15} />
        <select aria-label={english ? "Priority" : "优先级"} value={options.priority}
          onChange={event => onChange({ ...options, priority: event.target.value as Priority })}>
          {priorityChoices.map(([value, zh, en]) => <option key={value} value={value}>{english ? en : zh}</option>)}
        </select>
      </label>
    </div>
  );
}

export function WindowsEmpty({ view, language, searching, completed }: {
  view: TaskView; language: string; searching: boolean; completed: number;
}) {
  const english = language === "en";
  const done = view === "today" && completed > 0;
  const copy = searching ? ["没有匹配的任务", "试试其他标题、项目或备注。", "No matches", "Try another title, project or note."]
    : view === "upcoming" ? ["接下来暂无安排", "未来的计划会按日期显示在这里。", "Nothing planned yet", "Future tasks will appear here by date."]
    : done ? ["今天的任务都完成了", "辛苦了，休息一下吧。", "All done for today", "Nice work. Take a break."]
    : ["从一件小事开始", "在上方输入任务，按 Enter 添加。", "Start with one small task", "Type a task above and press Enter."];
  return (
    <section className="win-empty">
      {searching && <Icon name="search" size={24} />}
      <h2>{copy[english ? 2 : 0]}</h2>
      <p>{copy[english ? 3 : 1]}</p>
    </section>
  );
}
