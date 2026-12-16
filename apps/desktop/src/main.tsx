import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { native, panelBackdrop, platform } from "./bridge.js";
import { Panel } from "./Panel.js";
import { Notch } from "./Notch.js";
import { installContextMenuGuard } from "./contextGuard.js";
import "./style.css";
import "./windows.css";
import "./dinggaoTools.css";

const notch = new URLSearchParams(location.search).get("surface") === "notch";
document.body.dataset.native = String(native);
document.body.dataset.surface = notch ? "notch" : "panel";
installContextMenuGuard();
document.body.dataset.platform = platform;
if (!notch) void panelBackdrop().then((backdrop) => { document.body.dataset.backdrop = backdrop; });
createRoot(document.getElementById("root")!).render(
  // Spatial motion uses our live media hook; Motion's user flag is a mount-time snapshot.
  <MotionConfig reducedMotion="never">
    {notch ? <Notch /> : <Panel />}
  </MotionConfig>,
);
