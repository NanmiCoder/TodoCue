import { useEffect } from "react";
import { motion } from "motion/react";
import { Icon } from "./icons.js";
import { KEY_CARD } from "./listKeys.js";

/** The keyboard card (?): every single-key command of the list, closed by Esc, ? or a press outside. */
export function KeyCard({ language, onClose }: { language: string; onClose: () => void }) {
  const en = language === "en";
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "?") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return (
    <motion.div className="triage-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      transition={{ duration: 0.14 }} onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="key-card" role="dialog" aria-modal="true" aria-label={en ? "Keyboard shortcuts" : "键盘快捷键"}>
        <header>
          <Icon name="keyboard" size={15} />
          <strong>{en ? "Keyboard" : "键盘操作"}</strong>
          <button type="button" className="icon-button" aria-label={en ? "Close" : "关闭"} onClick={onClose}><Icon name="close" size={12} /></button>
        </header>
        <dl>
          {KEY_CARD.map(([keys, zh, english]) => (
            <div key={keys}><dt>{keys.split(" / ").map((k) => <kbd key={k}>{k}</kbd>)}</dt><dd>{en ? english : zh}</dd></div>
          ))}
        </dl>
        <p>{en ? "Single keys work when no text field has focus." : "光标不在输入框里时，单个按键即可生效。"}</p>
      </div>
    </motion.div>
  );
}
