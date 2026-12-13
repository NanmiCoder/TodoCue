import { useEffect, useRef } from "react";
import { gaugeValue, mountInstrument } from "./dinggaoLens.js";

interface GaugeProps {
  count: number;
  completed: number;
  total: number;
  english: boolean;
}

export function DinggaoGauge({ count, completed, total, english }: GaugeProps) {
  const host = useRef<HTMLDivElement>(null);
  const optics = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const instrument = useRef<ReturnType<typeof mountInstrument> | null>(null);
  const { fraction, readout } = gaugeValue(count, completed, total);
  const initial = useRef({ fraction, readout });
  useEffect(() => {
    if (!host.current || !optics.current || !overlay.current) return;
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    instrument.current = mountInstrument(host.current, optics.current, overlay.current, { ...initial.current, dark });
    return () => {
      instrument.current?.destroy();
      instrument.current = null;
    };
  }, []);
  useEffect(() => {
    const theme = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => instrument.current?.update({ fraction, readout, dark: theme.matches });
    update();
    theme.addEventListener("change", update);
    return () => theme.removeEventListener("change", update);
  }, [fraction, readout]);
  const progress = total > 0 ? {
    role: "progressbar",
    "aria-label": english ? "Today's progress" : "今日进度",
    "aria-valuenow": completed,
    "aria-valuemin": 0,
    "aria-valuemax": total,
    "aria-valuetext": readout,
  } : { "aria-hidden": true };
  return (
    <div className="dg-gauge" ref={host} {...progress}>
      <canvas aria-hidden="true" ref={optics} />
      <canvas aria-hidden="true" ref={overlay} />
    </div>
  );
}
