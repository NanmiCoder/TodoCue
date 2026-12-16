export interface InstrumentState {
  fraction: number | null;
  readout: string;
  /** Small line under the readout, in the dial's open bottom (e.g. "3/8"). */
  caption?: string;
  dark: boolean;
  dock?: boolean;
  vertical?: boolean;
}

export function gaugeValue(count: number, completed: number, total: number) {
  const fraction = total > 0 ? Math.min(1, Math.max(0, completed / total)) : null;
  const readout = fraction === null ? String(count).padStart(2, "0") : `${Math.max(0, Math.min(100, Math.floor(completed * 100 / total)))}%`;
  return { fraction, readout };
}

/** Frame-rate independent spring (stiffness 296, damping 28): a small rebound, then rest. */
export function springStep(position: number, velocity: number, target: number, seconds: number) {
  const offset = position - target;
  const decay = Math.exp(-14 * seconds);
  const wave = Math.sin(10 * seconds) / 10;
  const cosine = Math.cos(10 * seconds);
  return {
    position: target + decay * (offset * cosine + (velocity + 14 * offset) * wave),
    velocity: decay * (velocity * cosine - (14 * velocity + 296 * offset) * wave),
  };
}

/** True once the marker is close enough to its target that another frame would not move a pixel. */
export function settled(position: number, velocity: number, target: number) {
  return Math.abs(position - target) < 1e-4 && Math.abs(velocity) < 1e-3;
}

export const TICKS = 50;
const SWEEP = Math.PI * 14 / 9;
const BRAND = "#f26a2e";
const font = (weight: number, size: number) =>
  `${weight} ${size}px "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei UI", sans-serif`;

/** How many ticks are lit for a fraction: none at 0, every tick at 1, and at least one once work is done. */
export function litTicks(fraction: number | null) {
  if (fraction === null || fraction <= 0) return -1;
  return Math.max(0, Math.min(TICKS, Math.round(fraction * TICKS)));
}

function palette(dark: boolean) {
  return dark
    ? { paper: "#050608", ink: "#f8f9fb", muted: "#a5adb9", idle: "#f8f9fb38", major: "#f8f9fb5c" }
    : { paper: "#ffffff", ink: "#050608", muted: "#626974", idle: "#05060824", major: "#05060842" };
}

function drawDial(context: CanvasRenderingContext2D, state: InstrumentState, position: number) {
  const colors = palette(state.dark);
  const lit = litTicks(state.fraction === null ? null : position);
  for (let index = 0; index <= TICKS; index++) {
    const major = index % 5 === 0;
    context.save();
    context.translate(50, 50);
    context.rotate((index / TICKS - .5) * SWEEP);
    context.fillStyle = index <= lit ? BRAND : major ? colors.major : colors.idle;
    if (major) context.fillRect(-.8, -42, 1.6, 9);
    else context.fillRect(-.5, -40, 1, 5);
    context.restore();
  }
  if (state.fraction !== null) {
    const angle = (position - .5) * SWEEP;
    const left = 50 + 37.5 * Math.sin(angle);
    const top = 50 - 37.5 * Math.cos(angle);
    context.beginPath();
    context.arc(left, top, 4.6, 0, Math.PI * 2);
    context.fillStyle = colors.paper;
    context.fill();
    context.beginPath();
    context.arc(left, top, 3.2, 0, Math.PI * 2);
    context.fillStyle = BRAND;
    context.fill();
  }
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = colors.ink;
  context.font = font(620, state.readout.length > 3 ? 17 : 20);
  context.fillText(state.readout, 50, 49, 52);
  if (state.caption) {
    context.fillStyle = colors.muted;
    context.font = font(500, 8.5);
    context.fillText(state.caption, 50, 86, 30);
  }
}

function drawDock(context: CanvasRenderingContext2D, state: InstrumentState, position: number, width: number) {
  const colors = palette(state.dark);
  context.beginPath();
  context.arc(17, 16, 8.5, 0, Math.PI * 2);
  context.strokeStyle = state.dark ? "#f8f9fb2e" : "#0506081f";
  context.lineWidth = 2.4;
  context.stroke();
  if (state.fraction !== null && position > 0) {
    context.beginPath();
    context.arc(17, 16, 8.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, position));
    context.strokeStyle = BRAND;
    context.lineCap = "round";
    context.stroke();
  } else {
    context.beginPath();
    context.arc(17, 16, 3, 0, Math.PI * 2);
    context.fillStyle = BRAND;
    context.fill();
  }
  context.fillStyle = colors.ink;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = font(620, state.readout.length === 3 ? 12 : 14);
  if (state.vertical) {
    context.translate(width - 20, 16);
    context.rotate(-Math.PI / 2);
    context.fillText(state.readout, 0, .5, 24);
  } else {
    context.fillText(state.readout, width - 20, 16.5, 24);
  }
}

function draw(layer: HTMLCanvasElement, state: InstrumentState, position: number) {
  const context = layer.getContext("2d");
  if (!context) return;
  const size = state.dock ? layer.height / 32 : Math.min(layer.width, layer.height) / 100;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, layer.width, layer.height);
  context.setTransform(size, 0, 0, size, state.dock ? 0 : (layer.width - 100 * size) / 2,
    state.dock ? 0 : (layer.height - 100 * size) / 2);
  if (state.dock) drawDock(context, state, position, layer.width / size);
  else drawDial(context, state, position);
}

/**
 * Draws the day dial (or the edge-bar capsule with `dock`) into one canvas. It is flat and static:
 * the only motion is the lit arc and its marker springing to a new value, and the frame loop stops as
 * soon as they come to rest, so an open panel costs nothing while nothing changes.
 */
export function mountInstrument(host: HTMLElement, canvas: HTMLCanvasElement, initial: InstrumentState) {
  let state = initial;
  let marker = { position: state.fraction ?? 0, velocity: 0 };
  let frame = 0;
  let last = 0;
  let disposed = false;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const paint = () => draw(canvas, state, marker.position);
  const step = (now: number) => {
    frame = 0;
    if (disposed) return;
    const target = state.fraction ?? 0;
    const seconds = last ? Math.min((now - last) / 1000, .05) : 0;
    last = now;
    marker = springStep(marker.position, marker.velocity, target, seconds);
    if (settled(marker.position, marker.velocity, target) || document.hidden) {
      marker = { position: target, velocity: 0 };
      last = 0;
    } else {
      frame = requestAnimationFrame(step);
    }
    paint();
  };
  const resize = () => {
    if (disposed || !host.clientWidth || !host.clientHeight) return;
    const density = Math.max(2, Math.min(3, window.devicePixelRatio || 1));
    const width = Math.max(1, Math.round(host.clientWidth * density));
    const height = Math.max(1, Math.round(host.clientHeight * density));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    paint();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  void document.fonts?.load(font(620, 20)).then(paint, () => undefined);
  resize();
  return {
    update(next: InstrumentState) {
      const target = next.fraction ?? 0;
      const moved = (state.fraction ?? 0) !== target;
      state = next;
      if (!moved || reduced.matches || document.hidden) {
        if (moved) marker = { position: target, velocity: 0 };
        paint();
        return;
      }
      if (!frame) {
        last = 0;
        frame = requestAnimationFrame(step);
      }
    },
    destroy() {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}
