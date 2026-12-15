import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AnimatePresence, motion } from "motion/react";
import { client } from "./bridge.js";
import { isSmartCapture } from "./captureParser.js";
import { dayLabel } from "./dates.js";
import { phrases, translate } from "./i18n.js";
import { Icon } from "./icons.js";
import { platform } from "./platform.js";
import { isCompositionKey, QuickAddRequest } from "./quickAdd.js";
import { motionTokens } from "./tokens.js";
import type { NotifyInput } from "./toast.js";
import { defaultQuickOptions, quickPlan, WindowsQuickOptions } from "./WindowsHome.js";
import type { PanelRoute as Route } from "./panelVisibility.js";

/**
 * The quick-add field's state. It lives in the panel (not in the form) so the text survives a trip
 * to another page, and so shortcuts and the empty state can focus it.
 */
export function useQuickAdd(route: Route) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState("");
  const [options, setOptions] = useState(defaultQuickOptions);
  function clear() {
    setText("");
    setOptions(defaultQuickOptions);
  }
  const request = useRef(new QuickAddRequest());
  /** Bumped whenever something outside the field takes the pointer or focus. */
  const focusRevision = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const pendingFocus = useRef(false);
  const [focusTick, setFocusTick] = useState(0);
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    if (route === "list" && !input.current?.closest("[inert]")) input.current?.focus();
  }, [route, focusTick]);
  /** Focus the field once the list page is showing (it may be mid-transition). */
  function requestFocus() {
    pendingFocus.current = true;
    setFocusTick((value) => value + 1);
  }
  return {
    focused, setFocused, text, setText, options, setOptions, clear,
    request, focusRevision, input, requestFocus,
  };
}
export type QuickAdd = ReturnType<typeof useQuickAdd>;

/** The quick-add form: Enter adds to the shown day; pasted lines and smart text go to capture. */
export function PanelQuickAdd({
  quick,
  revealRef,
  windowsHome,
  smart,
  addDate,
  today,
  hasBoard,
  language,
  online,
  saving,
  reduced,
  stillOnPage,
  run,
  notify,
  onCapture,
  onCompose,
}: {
  quick: QuickAdd;
  revealRef?: RefObject<HTMLFormElement | null>;
  windowsHome: boolean;
  /** The text reads like a smart capture (a time, a list, …). */
  smart: boolean;
  addDate?: string;
  today?: string;
  hasBoard: boolean;
  language: string;
  online: boolean;
  saving: boolean;
  reduced: boolean;
  /** The page the form was submitted on is still the one showing. */
  stillOnPage: () => boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
  notify: (input: NotifyInput) => void;
  onCapture: (text: string) => void;
  onCompose: (title: string) => void;
}) {
  const t = translate(language);
  const p = phrases(language);
  const { text, focused, options, request, focusRevision, input } = quick;
  return (
    <motion.form
      ref={revealRef}
      className="tile frost quick-add"
      onSubmit={(event) => {
        event.preventDefault();
        if (!text.trim() || saving || !online) return;
        if (isSmartCapture(text)) {
          onCapture(text);
          return;
        }
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        const revision = focusRevision.current;
        const ownsFocus = document.activeElement === input.current ||
          document.activeElement === submitter || (!!submitter && document.activeElement === document.body);
        const payload = windowsHome && addDate
          ? { title: text, ...quickPlan(addDate, options) }
          : { title: text, scheduledDate: addDate };
        const operation = request.current.begin(payload);
        if (!operation) return;
        // Disabling the submit button can move focus to BODY before the response.
        if (ownsFocus) input.current?.focus();
        void run(async () => {
          try {
            const created = await client.createTask(payload, { idempotencyKey: operation.key });
            notify({
              message: p.addedTask(created.task.title),
            });
            const restoreFocus = ownsFocus && stillOnPage() && focusRevision.current === revision && (
              document.activeElement === input.current || document.activeElement === submitter ||
              document.activeElement === document.body
            );
            if (request.current.commit(operation)) quick.clear();
            if (restoreFocus) requestAnimationFrame(() => {
              if (stillOnPage() && focusRevision.current === revision)
                input.current?.focus();
            });
          } finally { request.current.settle(); }
        });
      }}
    >
      <div className="quick-row">
        <motion.button
          className={`quick-disc ${focused || text.trim() ? "focused" : ""}`}
          type={text.trim() ? "submit" : "button"}
          onClick={() => {
            if (!text.trim()) input.current?.focus();
          }}
          disabled={!online || saving}
          aria-label={text.trim() ? t("save") : t("addATask")}
          whileTap={reduced ? undefined : { scale: 0.9 }}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={text.trim() ? "send" : "plus"}
              initial={{ opacity: 0, scale: reduced ? 1 : 0.4 }}
              animate={{
                opacity: 1,
                scale: 1,
                rotate:
                  !text.trim() && focused && !reduced
                    ? 90
                    : 0,
              }}
              exit={{ opacity: 0, scale: reduced ? 1 : 0.4 }}
              transition={reduced ? { duration: 0.12 } : motionTokens.snap}
            >
              <Icon name={text.trim() ? "up" : "plus"} size={20} />
            </motion.span>
          </AnimatePresence>
        </motion.button>
        <input
          ref={input}
          value={text}
          onFocus={() => quick.setFocused(true)}
          onBlur={() => quick.setFocused(false)}
          onInput={() => request.current.edited()}
          onPaste={event => {
            const pasted = event.clipboardData.getData("text/plain");
            if (!/[\r\n]/.test(pasted) || !hasBoard) return;
            event.preventDefault();
            const field = event.currentTarget;
            const source = text.slice(0, field.selectionStart ?? text.length) + pasted + text.slice(field.selectionEnd ?? text.length);
            onCapture(source);
          }}
          onChange={(event) => {
            if (!event.target.value.trim()) quick.setOptions(defaultQuickOptions);
            quick.setText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              isCompositionKey(event.nativeEvent) &&
              event.key === "Enter"
            )
              event.preventDefault();
          }}
          placeholder={
            addDate && addDate !== today
              ? p.quickAddTo(dayLabel(addDate!, language))
              : windowsHome
                ? t("quickPlaceholderWindows")
              : t("quickPlaceholderToday")
          }
          aria-label={
            windowsHome ? t("quickAdd")
              : t("quickAddToday")
          }
          disabled={!online}
        />
        {(platform === "windows" || !text.trim()) && (
          <button
            className="icon-button"
            type="button"
            onClick={() => smart ? onCapture(text) : onCompose(text)}
            aria-label={t("details")}
            title={t("details")}
          >
            <Icon name="edit" />
          </button>
        )}
      </div>
      {windowsHome && !!text.trim() && (
        <WindowsQuickOptions language={language} smart={smart} options={options}
          onChange={next => {
            request.current.edited();
            quick.setOptions(next);
            input.current?.focus();
          }} />
      )}
      <AnimatePresence>
        {platform !== "windows" && (focused || text.trim()) && (
          <motion.div
            className="quick-details"
            initial={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={reduced ? { duration: 0.12 } : motionTokens.snap}
          >
            <span>
              <Icon name="calendar" size={12} />
              {addDate
                ? dayLabel(
                    addDate,
                    language,
                    today,
                  )
                : t("today")}
            </span>
            <button
              className="text-button"
              type="button"
              onClick={() => onCompose(text)}
            >
              {t("details")}
            </button>
            <span>↵</span>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.form>
  );
}
