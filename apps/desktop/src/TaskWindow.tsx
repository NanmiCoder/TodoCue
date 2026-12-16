import { useEffect, useRef, useState, type ReactElement } from "react";
import { AnimatePresence } from "motion/react";
import type { Task } from "@todocue/shared";

const blockSize = 24;

interface TaskWindowProps {
  tasks: Task[];
  dragging?: boolean;
  renderTask: (task: Task) => ReactElement;
}

function TaskBlock({ tasks, dragging, renderTask, first }: TaskWindowProps & { first: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const measured = useRef(0);
  const [nearby, setNearby] = useState(first);
  const [focused, setFocused] = useState(false);
  const visible = nearby || dragging || focused;
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearby(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return;
      if (!entry.isIntersecting && element.childElementCount) {
        measured.current = element.offsetHeight / tasks.length;
      }
      setNearby(entry.isIntersecting);
    }, { root: element.closest(".task-list"), rootMargin: "480px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [tasks.length]);
  return (
    <div
      ref={container}
      onFocus={() => setFocused(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      style={visible ? undefined : { height: (measured.current || 42) * tasks.length }}
    >
      {visible && tasks.map(renderTask)}
    </div>
  );
}

export function TaskWindow({ tasks, dragging, renderTask }: TaskWindowProps) {
  if (tasks.length <= blockSize * 2) {
    return <AnimatePresence initial={false} mode="popLayout">{tasks.map(renderTask)}</AnimatePresence>;
  }
  return Array.from({ length: Math.ceil(tasks.length / blockSize) }, (_, index) => (
    <TaskBlock
      key={index}
      first={index === 0}
      tasks={tasks.slice(index * blockSize, (index + 1) * blockSize)}
      dragging={dragging}
      renderTask={renderTask}
    />
  ));
}
