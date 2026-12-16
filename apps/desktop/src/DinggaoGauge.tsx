import { useEffect, useRef } from "react";
import { gaugeValue, mountInstrument, type InstrumentState } from "./dinggaoLens.js";

interface GaugeProps {
  count: number;
  completed: number;
  total: number;
  english: boolean;
}

export function DinggaoGauge({ count, completed, total, english }: GaugeProps) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const instrument = useRef<ReturnType<typeof mountInstrument> | null>(null);
  const { fraction, readout } = gaugeValue(count, completed, total);
  const caption = total > 0 ? `${completed}/${total}` : undefined;
  const latest = useRef<Omit<InstrumentState, "dark">>({ fraction, readout, caption });
  latest.current = { fraction, readout, caption };
  useEffect(() => {
    if (!host.current || !canvas.current) return;
    const theme = window.matchMedia("(prefers-color-scheme: dark)");
    instrument.current = mountInstrument(host.current, canvas.current, { ...latest.current, dark: theme.matches });
    const repaint = () => instrument.current?.update({ ...latest.current, dark: theme.matches });
    theme.addEventListener("change", repaint);
    return () => {
      theme.removeEventListener("change", repaint);
      instrument.current?.destroy();
      instrument.current = null;
    };
  }, []);
  useEffect(() => {
    instrument.current?.update({ fraction, readout, caption, dark: window.matchMedia("(prefers-color-scheme: dark)").matches });
  }, [fraction, readout, caption]);
  const progress = total > 0 ? {
    role: "progressbar",
    "aria-label": english ? "Today's progress" : "今天进度",
    "aria-valuenow": completed,
    "aria-valuemin": 0,
    "aria-valuemax": total,
    "aria-valuetext": english ? `${readout}, ${completed} of ${total} done` : `${readout}，已完成 ${completed}/${total}`,
  } : { "aria-hidden": true };
  return (
    <div className="dg-gauge" ref={host} {...progress}>
      <canvas aria-hidden="true" ref={canvas} />
    </div>
  );
}
