import type { Ref } from "react";
import type { Task } from "@todocue/shared";
import { dayLabel } from "./dates.js";
import { phrases, translate } from "./i18n.js";
import { deleteConfirmText } from "./taskMenu.js";
import type { PendingMove } from "./PanelDrag.js";

/** Deleting is permanent, so it always asks; the safe answer (Cancel) takes the keyboard. */
export function DeleteConfirmation({ task, language, disabled, cancelRef, onConfirm, onCancel }: {
  task: Task;
  language: string;
  disabled: boolean;
  cancelRef: Ref<HTMLButtonElement>;
  onConfirm: (task: Task) => void;
  onCancel: () => void;
}) {
  return (
    <div className="confirmation frost" role="alertdialog" aria-label={deleteConfirmText(language).title}>
      <h3>{deleteConfirmText(language).title}</h3>
      <p>{deleteConfirmText(language).body}</p>
      <button
        className="pill danger"
        disabled={disabled}
        onClick={() => onConfirm(task)}
      >
        {deleteConfirmText(language).confirm}
      </button>
      <button className="text-button" ref={cancelRef} onClick={onCancel}>
        {deleteConfirmText(language).cancel}
      </button>
    </div>
  );
}

/** A dragged plan that lands after the deadline: move it anyway (the deadline stays) or leave it. */
export function PastDeadlineConfirmation({ move, language, today, onConfirm, onCancel }: {
  move: PendingMove;
  language: string;
  today?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  return (
    <div className="confirmation frost" role="alertdialog">
      <h3>{t("pastDeadlineTitle")}</h3>
      <p>
        {p.pastDeadlineBody(move.title, dayLabel(move.input.targetGroup, language, today))}
      </p>
      <button
        className="pill"
        onClick={onConfirm}
      >
        {t("keepDeadline")}
      </button>
      <button className="text-button" onClick={onCancel}>
        {t("cancelAction")}
      </button>
    </div>
  );
}
