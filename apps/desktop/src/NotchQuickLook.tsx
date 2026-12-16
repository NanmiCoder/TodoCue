import type { FormEvent, ReactNode, RefObject } from "react";
import { AnimatePresence } from "motion/react";
import type { Board } from "@todocue/client";
import type { Task } from "@todocue/shared";
import { client } from "./bridge.js";
import { Gauge, Mark, TaskRow } from "./components.js";
import { menuTriggers, type MenuAnchor } from "./ContextMenu.js";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { TaskMetadata } from "./metadata.js";
import type { Cue } from "./model.js";
import { CueCard } from "./NotchCue.js";
import type { CueHandlers } from "./NotchStack.js";
import { NotchToastSlot, type NotchToast } from "./NotchToast.js";
import { isCompositionKey, type QuickAddRequest } from "./quickAdd.js";
import type { UndoAction } from "./toast.js";

/** What the quick look's task buttons do. Each runs through the notch's single action gate. */
export interface NotchTaskHandlers {
  open: (task: Task) => void;
  menu: (task: Task, anchor: MenuAnchor) => void;
  complete: (task: Task) => void;
  /** A row's own completion control: resolves false when the write failed. */
  completeRow: (task: Task) => Promise<false | undefined>;
  snooze: (task: Task) => void;
  tomorrow: (task: Task) => void;
}

type Row = Board["today"]["items"][number];

/**
 * The quick look: today's header with progress, reminders waiting for an answer, the next task with
 * its quick actions, the rest of today (five rows at most), and the quick-add field.
 */
export function NotchQuickLook({
  language,
  board,
  online,
  saving,
  reduced,
  toast,
  onUndo,
  onDismissToast,
  pinned,
  onTogglePin,
  onNewTask,
  onReconnect,
  cues,
  cueHandlers,
  next,
  nextReason,
  countdown,
  rows,
  tasks,
  onOpenPanel,
  quickAdd,
}: {
  language: string;
  board: Board | null;
  online: boolean;
  saving: boolean;
  reduced: boolean;
  toast: NotchToast | null;
  onUndo: (action: UndoAction) => void;
  onDismissToast: () => void;
  pinned: boolean;
  onTogglePin: () => void;
  onNewTask: () => void;
  onReconnect: () => void;
  cues: Cue[];
  cueHandlers: CueHandlers;
  next?: Task;
  nextReason: string;
  countdown: { text: string; late: boolean } | null;
  rows: Row[];
  tasks: NotchTaskHandlers;
  onOpenPanel: () => void;
  quickAdd: ReactNode;
}) {
  const t = translate(language);
  const p = phrases(language);
  const { now, busyKeys, arrivedAt, onOpen, onAnswer } = cueHandlers;
  return (
    <>
      <NotchToastSlot toast={toast} language={language} online={online} reduced={reduced}
        onUndo={onUndo} onDismiss={onDismissToast} />
      <div className={`notch-quick-header ${toast ? "is-covered" : ""}`} aria-hidden={!!toast}>
        <Mark />
        <div>
          <strong>
            {t("notchToday")}
          </strong>
          <span>
            {board &&
              new Intl.DateTimeFormat(language, {
                month: "short",
                day: "numeric",
                weekday: "short",
                timeZone: board.context.timezone,
              }).format(new Date(board.context.now))}
          </span>
        </div>
        <div className="notch-progress">
        <Gauge
          showsLabel={false}
          diameter={24}
          ready={!!board}
          completed={board?.today.completed.length ?? 0}
          total={
            (board?.today.remaining ?? 0) +
            (board?.today.completed.length ?? 0)
          }
        />
        <span>{board?.today.remaining
          ? p.leftCount(board.today.remaining)
          : board?.today.completed.length ? t("allClear") : t("nothingPlanned")}</span>
        </div>
        <button
          className="icon-button"
          onClick={onNewTask}
          aria-label={t("newTask")}
        >
          <Icon name="plus" />
        </button>
        <button
          className={`icon-button ${pinned ? "accent" : ""}`}
          data-pin-control
          onClick={onTogglePin}
          aria-pressed={pinned}
          aria-label={
            pinned ? t("unpinQuickLook") : t("pinQuickLook")
          }
        >
          <Icon name="pin" />
        </button>
      </div>
      {!online && (
        <p className="notch-notice">
          {t("offline")}
          <button onClick={onReconnect}>
            {t("reconnect")}
          </button>
        </p>
      )}
      {cues.length > 0 && (
        <section className="notch-pending" aria-label={t("waitingForYou")}>
          <h3>
            {t("waitingForYou")} <span>{cues.length}</span>
          </h3>
          <AnimatePresence initial={false}>
            {cues.map((cue) => (
              <CueCard
                key={cue.key}
                cue={cue}
                featured={false}
                language={language}
                now={now}
                arrivedAt={arrivedAt(cue)}
                disabled={!online || busyKeys.has(cue.key)}
                completing={busyKeys.has(cue.key)}
                onOpen={() => onOpen(cue)}
                onAnswer={(action) => onAnswer(cue, action)}
                onFold={() => {}}
              />
            ))}
          </AnimatePresence>
        </section>
      )}
      {next && (
        <section className="notch-next" {...menuTriggers((anchor) => tasks.menu(next, anchor))}>
          <div className="next-heading">
            <span className="eyebrow">NEXT</span>
            <span>{t("next")}</span>
            <span className={`notch-next-reason ${countdown?.late || board?.next.next?.group === "overdue" ? "is-late" : ""}`}>
              {countdown?.text ?? nextReason}
            </span>
          </div>
          <button
            className="next-title"
            onClick={() => tasks.open(next)}
          >
            {next.title}
          </button>
          <TaskMetadata
            task={next}
            language={language}
            today={board?.context.today}
          />
          <div className="notch-next-actions">
            <button
              className="pill"
              disabled={!online || saving}
              onClick={() => tasks.complete(next)}
            >
              <span className="orange-disc">
                <Icon name="check" />
              </span>
              {t("complete")}
            </button>
            <button
              className="pill secondary"
              disabled={!online || saving}
              onClick={() => tasks.snooze(next)}
            >
              <span className="quiet-disc"><Icon name="snooze" size={10} /></span>
              {t("remindInTen")}
            </button>
            <button
              className="pill secondary"
              disabled={!online || saving}
              onClick={() => tasks.tomorrow(next)}
            >
              <span className="quiet-disc"><Icon name="tomorrow" size={10} /></span>
              {t("tomorrow")}
            </button>
            <button
              className="icon-button"
              onClick={() => tasks.open(next)}
              aria-label={t("details")}
            >
              <Icon name="chevron" />
            </button>
          </div>
        </section>
      )}
      <div className="notch-today-rows">
        {["overdue", "must", "scheduled"].map((section) => {
          const group = rows.filter(
            (item) => item.section === section,
          );
          return (
            group.length > 0 && (
              <section key={section}>
                <h3>
                  {t(section as "overdue" | "must" | "scheduled")}{" "}
                  <span>{group.length}</span>
                </h3>
                {group.map(({ task }) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    today={board?.context.today}
                    disabled={!online || saving}
                    onMenu={(task, anchor) => tasks.menu(task, anchor)}
                    onComplete={tasks.completeRow}
                    onOpen={(task) => tasks.open(task)}
                    trailingActions={<>
                      <button className="icon-button" disabled={!online || saving}
                        aria-label={`${t("snooze")} ${task.title}`}
                        onClick={() => tasks.snooze(task)}>
                        <Icon name="snooze" size={13} />
                      </button>
                      <button className="icon-button" disabled={!online || saving}
                        aria-label={`${t("moveToTomorrow")} ${task.title}`}
                        onClick={() => tasks.tomorrow(task)}>
                        <Icon name="tomorrow" size={13} />
                      </button>
                    </>}
                  />
                ))}
              </section>
            )
          );
        })}
      </div>
      {!next && rows.length === 0 && (
        <div className="notch-empty">
          <span className="orange-disc"><Icon name={board?.today.completed.length ? "check" : "plus"} size={15} /></span>
          <div><strong>{board?.today.completed.length ? t("allClearToday") : t("nothingPlannedToday")}</strong>
            <p>{t("notchEmptyHint")}</p></div>
        </div>
      )}
      {(board?.today.items.length ?? 0) >
        rows.length + (next ? 1 : 0) && (
        // A count, not a second "view all": the button under the field already opens the panel.
        <p className="notch-more">
          {p.moreTasks((board?.today.items.length ?? 0) - rows.length - (next ? 1 : 0))}
        </p>
      )}
      {quickAdd}
    </>
  );
}

/** Today's quick-add field at the foot of the quick look; Enter creates the task for today. */
export function NotchQuickAdd({
  language,
  text,
  onText,
  inputRef,
  request,
  focusRevision,
  today,
  online,
  saving,
  busy,
  stillOpen,
  taskAction,
  onFocusQuickAdd,
  onFieldFocus,
  onOpenPanel,
}: {
  language: string;
  text: string;
  onText: (text: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  request: RefObject<QuickAddRequest>;
  /** Bumped whenever something other than the field is pressed or focused. */
  focusRevision: RefObject<number>;
  today?: string;
  online: boolean;
  saving: boolean;
  /** Another write is in flight. */
  busy: () => boolean;
  /** The quick look is still expanded. */
  stillOpen: () => boolean;
  taskAction: (action: () => Promise<unknown>) => Promise<void>;
  onFocusQuickAdd: () => void;
  onFieldFocus: () => void;
  onOpenPanel: () => void;
}) {
  const t = translate(language);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim() || busy() || !online)
      return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const revision = focusRevision.current;
    const ownsFocus = document.activeElement === inputRef.current ||
      document.activeElement === submitter || (!!submitter && document.activeElement === document.body);
    const title = text,
      payload = {
        title,
        scheduledDate: today,
      };
    const operation = request.current.begin(payload);
    if (!operation) return;
    if (ownsFocus) inputRef.current?.focus();
    void taskAction(async () => {
      try {
        await client.createTask(payload, { idempotencyKey: operation.key });
        const restoreFocus = ownsFocus && stillOpen() && focusRevision.current === revision && (
          document.activeElement === inputRef.current || document.activeElement === submitter ||
          document.activeElement === document.body
        );
        if (request.current.commit(operation)) onText("");
        // Saving must not reclaim focus after an outside click or another control.
        if (restoreFocus) requestAnimationFrame(() => {
          if (stillOpen() && focusRevision.current === revision)
            inputRef.current?.focus();
        });
      } finally { request.current.settle(); }
    });
  }
  return (
    <form
      className="notch-quick-add"
      aria-busy={saving}
      onSubmit={submit}
    >
      <div className={`notch-quick-field ${text.trim() ? "has-text" : ""}`}>
      <button
        className="orange-disc"
        type="button"
        disabled={!online || saving}
        onClick={onFocusQuickAdd}
        aria-label={t("focusQuickAdd")}
      >
        <Icon name="plus" />
      </button>
      <input
        ref={inputRef}
        value={text}
        onInput={() => request.current.edited()}
        onChange={(event) => onText(event.target.value)}
        onFocus={onFieldFocus}
        onKeyDown={(event) => {
          if (
            isCompositionKey(event.nativeEvent) &&
            event.key === "Enter"
          )
            event.preventDefault();
        }}
        placeholder={t("notchQuickPlaceholder")}
        aria-label={t("quickAddToday")}
        disabled={!online}
      />
      {saving ? <span className="quick-saving" role="status" aria-label={t("saving")} />
        : text.trim() && <button type="submit" className="notch-quick-submit" disabled={!online} aria-label={t("createTask")}><Icon name="up" size={12} /></button>}
      </div>
      <button
        className="pill secondary notch-open-all"
        type="button"
        onClick={onOpenPanel}
      >
        <span className="quiet-disc"><Icon name="open" size={10} /></span>
        {t("viewAll")}
      </button>
    </form>
  );
}
