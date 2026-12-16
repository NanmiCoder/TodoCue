import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { native, panelBackdrop, platform } from "./bridge.js";
import { applyTextScale, readTextScale } from "./textScale.js";
import { Panel } from "./Panel.js";
import { Notch } from "./Notch.js";
import { CaptureBar } from "./CaptureBar.js";
import { installContextMenuGuard } from "./contextGuard.js";
import "./style.css";
import "./windows.css";
import "./dinggaoTools.css";

const surface = new URLSearchParams(location.search).get("surface");
const notch = surface === "notch";
const capture = surface === "capture";
document.body.dataset.native = String(native);
document.body.dataset.surface = notch ? "notch" : capture ? "capture" : "panel";
installContextMenuGuard();
document.body.dataset.platform = platform;
applyTextScale(readTextScale());
// Another window (the panel menu) changed the size: follow it.
window.addEventListener("storage", (event) => { if (event.key === "todocue.textScale") applyTextScale(readTextScale()); });
if (!notch && !capture) void panelBackdrop().then((backdrop) => { document.body.dataset.backdrop = backdrop; });
createRoot(document.getElementById("root")!).render(
  // Spatial motion uses our live media hook; Motion's user flag is a mount-time snapshot.
  <MotionConfig reducedMotion="never">
    {notch ? <Notch /> : capture ? <CaptureBar /> : <Panel />}
  </MotionConfig>,
);
