import { useState } from "react";
import type { Board } from "@todocue/client";
import type { ListView, MoveTaskInput, Task } from "@todocue/shared";
import { client } from "./bridge.js";
import { TaskRow } from "./components.js";
import { dayLabel } from "./dates.js";
import { useTaskDrag, type DragProjection } from "./drag.js";
import { moveMessage, type NotifyInput } from "./toast.js";

/** A drag that would land past the task's deadline waits here for the person to confirm it. */
export interface PendingMove {
  id: string;
  input: MoveTaskInput;
  title: string;
}

/**
 * Dragging rows to reorder or to move them between days. A move across days in "upcoming" asks
 * through the reschedule dialog first; one past a deadline asks through `pendingMove`.
 */
export function usePanelDrag({
  board: liveBoard,
  view,
  disabled,
  language,
  onError,
  notify,
  refresh,
  onReschedule,
}: {
  board: Board | null;
  view: ListView;
  disabled: boolean;
  language: string;
  onError: (message: string) => void;
  notify: (input: NotifyInput) => void;
  refresh: () => Promise<unknown>;
  onReschedule: (pending: { task: Task; date: string; locked: boolean }) => void;
}) {
  const [moving, setMoving] = useState(false);
  const [pendingMove, setPendingMove] = useState<PendingMove | null>(null);
  function announceMove(
    input: MoveTaskInput,
    token?: string | null,
  ) {
    notify({
      message: moveMessage(
        input,
        language,
        dayLabel(input.targetGroup, language, liveBoard?.context.today),
      ),
      undo: token ? { kind: "order", token } : undefined,
    });
  }
  const taskDrag = useTaskDrag({
    board: liveBoard,
    view,
    disabled,
    onError,
    commit: async (id, input) => {
      if (input.view === "upcoming" && input.sourceGroup !== input.targetGroup) {
        const task = liveBoard?.all.find(item => item.id === id);
        if (task) onReschedule({ task, date: input.targetGroup, locked: true });
        return;
      }
      setMoving(true);
      try {
        const result = await client.moveTask(id, input, {
          idempotencyKey: crypto.randomUUID(),
        });
        announceMove(input, result.undoToken);
      } catch (error) {
        if (
          (error as { code?: string }).code === "DEADLINE_CONFIRMATION_REQUIRED"
        ) {
          setPendingMove({
            id,
            input,
            title: liveBoard?.all.find((task) => task.id === id)?.title ?? "",
          });
          return;
        }
        throw error;
      } finally {
        setMoving(false);
      }
      await refresh();
      await new Promise((resolve) => setTimeout(resolve, 220));
    },
  });
  return { taskDrag, moving, pendingMove, setPendingMove, announceMove };
}

/** The lifted card that follows the pointer, and settles onto its placeholder on release. */
export function DragCard({ drag }: { drag: DragProjection }) {
  return (
    <div
      aria-hidden="true"
      inert
      className={`drag-card graphite ${drag.landing ? "landing" : ""}`}
      style={{
        position: "fixed",
        left: drag.x,
        top: drag.y,
        width: drag.width,
        pointerEvents: "none",
        zIndex: 40,
        transform: drag.landing
          ? `translate(${drag.landing.x - drag.x}px, ${drag.landing.y - drag.y}px)`
          : undefined,
      }}
    >
      <TaskRow
        task={drag.task}
        disabled={false}
        onOpen={() => {}}
        onComplete={async () => {}}
      />
    </div>
  );
}
