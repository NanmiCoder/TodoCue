import { useState } from "react";
import { native, previewEdge, type DesktopSettings } from "./bridge.js";
import { Icon } from "./icons.js";

const placements = {
  top: ["查看顶部浮条", "Show top bar"], bottom: ["查看底部浮条", "Show bottom bar"],
  left: ["查看左侧浮条", "Show left bar"], right: ["查看右侧浮条", "Show right bar"],
} as const;

export function EdgePreviewButton({ settings, disabled, onEnable }: {
  settings: DesktopSettings; disabled: boolean; onEnable?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const english = settings.language === "en";
  const label = settings.notchEnabled ? placements[settings.notchPlacement][english ? 1 : 0]
    : english ? "Enable edge bar" : "启用边缘浮条";
  async function preview() {
    setBusy(true);
    setFailed(false);
    try {
      if (!settings.notchEnabled) await onEnable?.();
      await previewEdge();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="edge-preview-button" disabled={!native || disabled || busy || (!settings.notchEnabled && !onEnable)}
      onClick={() => void preview()} title={english ? "Hide this panel and show the edge bar for five seconds" : "收起主面板，在屏幕边缘展开浮条 5 秒"}>
      <Icon name="edge" size={16} />{label}
    </button>
    {failed && <span className="edge-preview-error" role="alert">{english ? "Could not show the edge bar. Check Desktop settings." : "未能显示浮条，请检查常驻设置。"}</span>}
  </>;
}
