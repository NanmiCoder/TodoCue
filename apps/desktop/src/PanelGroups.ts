import type { Board } from "@todocue/client";
import { planDate, dayLabel } from "./dates.js";
import { projectGroups, type DragProjection } from "./drag.js";
import type { TextKey } from "./i18n.js";

type View = "today" | "upcoming" | "all";

/**
 * The groups the list shows for a view: today's runtime sections, upcoming by planned day, all by
 * project (the "no project" group last, and always present in "all" unless searching). A drag in
 * progress is projected onto them.
 */
export function panelGroups({ board, view, search, t, language, drag, exclude }: {
  board: Board | null;
  view: View;
  search: string;
  t: (key: TextKey) => string;
  language: string;
  drag: DragProjection | null;
  /** A task shown elsewhere on the page (today's "next" card); left out of today's groups. */
  exclude?: string;
}) {
  const listTasks = (view === "upcoming" ? board?.upcoming : board?.all) ?? [];
  const matching = listTasks.filter(
    (task) =>
      !search.trim() ||
      [task.title, task.project ?? "", task.notes ?? ""].some((value) =>
        value.toLowerCase().includes(search.trim().toLowerCase()),
      ),
  );
  const groupKeys = [
    ...new Set(
      matching.map((task) =>
        view === "all" ? (task.project ?? "") : (planDate(task) ?? ""),
      ),
    ),
  ].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  if (
    view === "all" &&
    !search.trim() &&
    matching.length > 0 &&
    !groupKeys.includes("")
  )
    groupKeys.push("");
  const groups = projectGroups(
    view === "today"
      ? ["overdue", "must", "scheduled"].map((section) => ({
          key: `${board?.context.today}:${section}`,
          label: t(section as "overdue" | "must" | "scheduled"),
          tasks:
            board?.today.items
              .filter((item) => item.section === section && item.task.id !== exclude)
              .map((item) => item.task) ?? [],
          headId: board?.today.items.find((item) => item.section === section)?.task.id === exclude ? exclude : undefined,
        }))
      : groupKeys.map((key) => ({
          key,
          label:
            view === "all"
              ? key || t("ungrouped")
              : dayLabel(key, language, board?.context.today),
          tasks: matching.filter(
            (task) =>
              (view === "all"
                ? (task.project ?? "")
                : (planDate(task) ?? "")) === key,
          ),
        })),
    drag,
  );
  const count =
    view === "today" ? (board?.today.items.length ?? 0) : listTasks.length;
  const visibleCount = groups.reduce((n, group) => n + group.tasks.length, 0);
  return { groups, count, visibleCount };
}
