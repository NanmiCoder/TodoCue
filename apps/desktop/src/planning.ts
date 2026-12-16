import type { Board } from "@todocue/client";
import { priorityRank, type PlannerSnapshot, type Task } from "@todocue/shared";
import { DateTime } from "luxon";
import { dateOf, planDate, shiftDate } from "./dates.js";

export interface WorkEstimates {
  estimates: Record<string, number>;
  spentMinutes: Record<string, number>;
}

export interface PlanItem {
  task: Task;
  minutes: number | null;
  overEstimate: boolean;
  deadline: string | null;
  deferred: number;
  manualRank: number | null;
}

export function makePlan(board: Board, snapshot: PlannerSnapshot, work: WorkEstimates,
  available: number, now = Date.parse(board.context.now)) {
  const { today, timezone } = board.context;
  const tomorrow = shiftDate(today, 1);
  const end = DateTime.fromISO(`${today}T${snapshot.settings.workEnd}`, { zone: timezone });
  const capacity = Math.max(0, Math.floor((end.toMillis() - now) / 60_000));
  const ranks = new Map(board.ordering.groups.map(group => [
    `${group.view}:${group.group}`, new Map(group.taskIds.map((id, index) => [id, index + 1])),
  ]));
  const sections = new Map(board.today.items.map(item => [item.task.id, item.section]));
  function item(task: Task): PlanItem {
    const estimate = work.estimates[task.id] ?? task.estimateMinutes;
    const spent = work.spentMinutes[task.id] ?? 0;
    const remaining = estimate ? Math.ceil(estimate - spent) : 0;
    const group = sections.has(task.id) ? `today:${today}:${sections.get(task.id)}` : `upcoming:${planDate(task)}`;
    return {
      task, minutes: remaining > 0 ? remaining : null, overEstimate: !!estimate && remaining <= 0,
      deadline: task.dueDate ?? (task.dueAt ? dateOf(task.dueAt, task.timezone) : null),
      deferred: snapshot.deferrals[task.id] ?? 0,
      manualRank: ranks.get(group)?.get(task.id) ?? ranks.get(`all:${task.project ?? ""}`)?.get(task.id) ?? null,
    };
  }
  function urgency(entry: PlanItem) {
    if (entry.task.dueAt && Date.parse(entry.task.dueAt) <= now) return 0;
    if (entry.deadline && entry.deadline < today) return 0;
    if (entry.deadline === today) return 1;
    if (entry.deadline === tomorrow) return 2;
    return 3;
  }
  function compare(left: PlanItem, right: PlanItem) {
    return urgency(left) - urgency(right)
      || priorityRank[right.task.priority] - priorityRank[left.task.priority]
      || right.deferred - left.deferred
      || (left.deadline ?? "9999").localeCompare(right.deadline ?? "9999")
      || (left.task.dueAt ?? "9999").localeCompare(right.task.dueAt ?? "9999")
      || (left.manualRank ?? Infinity) - (right.manualRank ?? Infinity)
      || (left.minutes ?? Infinity) - (right.minutes ?? Infinity);
  }

  const remaining = board.today.items.map(({ task }) => item(task));
  const workload = remaining.reduce((sum, entry) => sum + (entry.minutes ?? 0), 0);
  const unknown = remaining.filter(entry => entry.minutes === null).length;
  const excess = Math.max(0, workload - capacity);
  const suggestions: PlanItem[] = [];
  let freed = 0;
  if (excess > 0) {
    const flexible = remaining.filter(entry => entry.minutes !== null && !entry.task.seriesId &&
      priorityRank[entry.task.priority] <= priorityRank.low && urgency(entry) > 2);
    for (const entry of flexible.sort(compare).reverse()) {
      suggestions.push(entry);
      freed += entry.minutes!;
      if (freed >= excess) break;
    }
  }

  const recommended: PlanItem[] = [];
  let budget = available;
  for (const entry of board.next.candidates.map(({ task }) => item(task)).sort(compare)) {
    if (!entry.minutes || entry.minutes > budget) continue;
    recommended.push(entry);
    budget -= entry.minutes;
    if (recommended.length === 3 || budget === 0) break;
  }
  const upcoming = board.all.filter(task => task.status === "todo" && !sections.has(task.id))
    .map(item).filter(entry => planDate(entry.task) === tomorrow || entry.deadline === tomorrow);
  const topThree = [...remaining, ...upcoming].sort(compare).slice(0, 3);
  return {
    today, tomorrow, completed: board.today.completed, remaining, workload, capacity, unknown,
    excess, suggestions, freed, recommended, topThree,
  };
}

function markdownTitle(task: Task) {
  return task.title.replace(/\s+/g, " ").trim().replace(/[\\`*_{}\[\]()<>#+.!|~&-]/g, "\\$&");
}

export function dailyReport(plan: ReturnType<typeof makePlan>, language: string) {
  const en = language === "en";
  function section(heading: string, tasks: Task[], done = false) {
    const lines = tasks.map(task => `- [${done ? "x" : " "}] ${markdownTitle(task)}`);
    return `## ${heading} (${tasks.length})\n${lines.join("\n") || (en ? "None" : "暂无")}`;
  }
  return [
    `# ${en ? "Daily report" : "工作日报"} · ${plan.today}`,
    section(en ? "Completed" : "今天完成", plan.completed, true),
    section(en ? "Remaining" : "今天剩余", plan.remaining.map(entry => entry.task)),
    section(en ? "Suggested deferrals" : "建议延期", plan.suggestions.map(entry => entry.task)),
    section(en ? "Tomorrow’s top three" : "明日三项", plan.topThree.map(entry => entry.task)),
  ].join("\n\n");
}
