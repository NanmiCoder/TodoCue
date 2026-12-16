import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { ContextInfo } from "@todocue/shared";
import { captureClipboard, captureHide, captureResize, client, onCaptureShow } from "./bridge.js";
import { captureChips, captureProblem, capturePayload, parseCapture, withoutChip } from "./captureParser.js";
import { Icon } from "./icons.js";
import { useReducedMotion } from "./useReducedMotion.js";
import { motionTokens } from "./tokens.js";

/**
 * The global quick-capture bar: one line, read live into chips, Enter saves and the bar goes away,
 * returning focus to whatever was in front. A short line on the clipboard is offered, never pasted.
 */
export function CaptureBar() {
  const reduced = !!useReducedMotion();
  const [text, setText] = useState("");
  const [context, setContext] = useState<ContextInfo | null>(null);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [message, setMessage] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLFormElement>(null);
  const language = document.documentElement.lang === "en" ? "en" : "zh-CN";
  const en = language === "en";

  const prepare = (seed: string) => {
    setText(seed);
    setState("idle");
    setMessage("");
    setClipboard(null);
    void client.context().then(setContext, () => setContext(null));
    if (!seed) void captureClipboard().then(setClipboard);
    requestAnimationFrame(() => input.current?.focus());
  };
  useEffect(() => {
    prepare("");
    let stop: (() => void) | undefined;
    void onCaptureShow(prepare).then((unlisten) => { stop = unlisten; });
    return () => stop?.();
  }, []);
  // The native window is as tall as what it shows.
  useLayoutEffect(() => {
    if (root.current) void captureResize(Math.ceil(root.current.getBoundingClientRect().height) + 16);
  });

  const chips = context ? captureChips(text, context, language, context.today) : [];
  const hide = () => { setText(""); void captureHide(); };
  const save = async () => {
    const title = text.trim();
    if (!title || state === "saving" || !context) return;
    const draft = chips.length ? parseCapture(title, context) : null;
    const problem = draft && captureProblem(draft, language);
    if (problem) { setState("error"); setMessage(problem); return; }
    setState("saving");
    try {
      await client.createTask(draft ? capturePayload(draft) : { title, scheduledDate: context.today });
      setState("saved");
      setTimeout(hide, reduced ? 300 : 650);
    } catch (failure) {
      setState("error");
      setMessage(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return (
    <form
      ref={root}
      className={`capture-bar is-${state}`}
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); hide(); }
        if (event.key === "Tab" && clipboard && !text) { event.preventDefault(); setText(clipboard); }
      }}
    >
      <div className="capture-row">
        <span className="capture-mark" aria-hidden="true">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span key={state === "saved" ? "done" : "add"} initial={{ scale: reduced ? 1 : 0.5, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }} exit={{ scale: reduced ? 1 : 0.5, opacity: 0 }} transition={reduced ? { duration: 0.1 } : motionTokens.pop}>
              <Icon name={state === "saved" ? "check" : "plus"} size={18} />
            </motion.span>
          </AnimatePresence>
        </span>
        <input
          ref={input}
          value={text}
          disabled={state === "saving" || state === "saved"}
          onChange={(event) => { setText(event.target.value); if (state === "error") setState("idle"); }}
          placeholder={en ? "Add a task — try “call Alex tomorrow 3pm !high”" : "记一件事，如「明天下午3点给王总回电 !高」"}
          aria-label={en ? "Quick capture" : "快速记录"}
          spellCheck={false}
        />
        <kbd>{state === "saved" ? (en ? "Added" : "已添加") : "↵"}</kbd>
      </div>
      {chips.length > 0 && state !== "saved" && (
        <div className="quick-chips capture-chips" role="group" aria-label={en ? "Read as" : "识别结果"}>
          {chips.map((chip) => (
            <span key={chip.key} className={`quick-chip is-${chip.key}`}>
              {chip.label}
              {chip.tokens.some(Boolean) && (
                <button type="button" aria-label={en ? `Don't read “${chip.label}”` : `不要识别「${chip.label}」`}
                  onClick={() => { setText(withoutChip(text, chip)); input.current?.focus(); }}>
                  <Icon name="close" size={9} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {!text && clipboard && state === "idle" && (
        <button type="button" className="capture-clip" onClick={() => { setText(clipboard); input.current?.focus(); }}>
          <kbd>Tab</kbd>
          <span>{en ? "Use clipboard:" : "用剪贴板："}</span>
          <em>{clipboard}</em>
        </button>
      )}
      {state === "error" && <p className="capture-error" role="alert">{message}</p>}
    </form>
  );
}
