export interface InstrumentState {
  fraction: number | null;
  readout: string;
  dark: boolean;
  dock?: boolean;
  vertical?: boolean;
}

export function gaugeValue(count: number, completed: number, total: number) {
  const fraction = total > 0 ? Math.min(1, Math.max(0, completed / total)) : null;
  const readout = fraction === null ? String(count).padStart(2, "0") : `${Math.max(0, Math.min(100, Math.floor(completed * 100 / total)))}%`;
  return { fraction, readout };
}

export function dampPointer(current: number, target: number, seconds: number) {
  return current + (target - current) * -Math.expm1(-14 * seconds);
}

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

const vertexSource = `#version 300 es
void main() {
  vec2 point = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(point * 2. - 1., 0., 1.);
}`;

const fragmentSource = `#version 300 es
precision highp float;
uniform vec2 size;
uniform vec2 gaze;
uniform float phase;
uniform float progress;
uniform bool dark;
uniform bool dock;
out vec4 pixel;
const float sweep = 4.8869219;
const vec3 ice = vec3(.776,.914,1.);
const vec3 cobalt = vec3(.141,.396,.918);
float unit;
vec3 paper;
vec3 ink;

float stroke(float distanceToEdge) {
  return 1. - smoothstep(-unit*.62, unit*.62, distanceToEdge);
}
vec3 stage(vec2 point) {
  if (dock) return paper;
  vec2 polar = point - 50.;
  float along = (atan(polar.x,-polar.y) / sweep + .5) * 50.;
  float index = clamp(floor(along+.5),0.,50.);
  float distanceFromLine = abs(along - index) * 3.55;
  float extent = abs(length(polar)-37.);
  float fade = mix(.35, 1., smoothstep(0.,5.,min(index,50.-index)));
  float litTicks = step(index,progress*50.);
  float major = 1.-step(.5, mod(index,5.));
  float tick = stroke(max(distanceFromLine - mix(.48,.87,major), extent - mix(2.2,5.2,major)));
  float opacity = mix(.21,.69,litTicks) + major*.22;
  return mix(paper, ink, fade * tick * opacity);
}
void main() {
  float scale = dock ? 32./size.y : 100./min(size.x,size.y);
  unit = scale;
  vec2 point = vec2(gl_FragCoord.x,size.y-gl_FragCoord.y)*scale;
  if (!dock) point -= (size*scale-100.)*.5;
  paper = dark ? vec3(.01961,.02353,.03137) : vec3(1.);
  ink = dark ? vec3(.97255,.97647,.98431) : vec3(.01961,.02353,.03137);
  float angle = (progress-.5)*sweep;
  vec2 center = dock ? vec2(17.,16.) : vec2(50.) + 37.*vec2(sin(angle),-cos(angle));
  vec2 orbit = vec2(cos(phase),sin(phase));
  float radius = dock ? 8.3 : 6.7;
  vec2 offset = (point - center) / radius;
  offset -= .08 * gaze;
  offset *= 1. + (.035*orbit.x+.09*gaze.x)*vec2(-1.,1.);
  offset.x += .055*offset.y*(gaze.y + orbit.y*.45);
  float radial = length(offset);
  vec3 color = stage(point);
  if (radial < 3.2) {
    vec2 shade = offset-vec2(0.,.26);
    color *= 1.-.20*exp(-1.3*dot(shade,shade));
    vec2 transmission = offset - vec2(.2,.68);
    color = mix(color, cobalt, .095*exp(-1.6*dot(transmission,transmission)));
    if (radial < 1.+unit/radius) {
      vec3 normal = normalize(vec3(offset, sqrt(max(.001,1.-radial*radial))));
      vec3 incident = normalize(vec3(gaze*.23+orbit*.075,-1.));
      vec2 red = refract(incident,normal,1./1.475).xy;
      vec2 green = refract(incident,normal,1./1.49).xy;
      vec2 blue = refract(incident,normal,1./1.51).xy;
      float depth = radius*(1.3+normal.z);
      vec3 through = vec3(stage(point+depth*red).r,stage(point+depth*green).g,stage(point+depth*blue).b);
      float fresnel = pow(1.-clamp(dot(-incident,normal),0.,1.),2.5);
      vec3 light = normalize(vec3(-.55+orbit.x*.21+gaze.x*.32,-.7+orbit.y*.16+gaze.y*.32,.88));
      float specular = pow(max(dot(normal,light),0.),22.);
      vec3 glass = mix(cobalt,ice,smoothstep(-.6,1.,dot(normal,light)));
      glass = mix(through,glass,.8-.19*normal.z);
      glass = mix(glass,vec3(1.),clamp(.8*specular+.64*fresnel,0.,1.));
      color = mix(color,glass,stroke((radial-1.)*radius));
    }
  }
  pixel = vec4(color,1.);
}`;

function compileOptics(context: WebGL2RenderingContext) {
  const program = context.createProgram();
  if (!program) return null;
  for (const [kind, source] of [[context.VERTEX_SHADER, vertexSource], [context.FRAGMENT_SHADER, fragmentSource]] as const) {
    const shader = context.createShader(kind);
    if (!shader) {
      context.deleteProgram(program);
      return null;
    }
    context.shaderSource(shader, source);
    context.compileShader(shader);
    context.attachShader(program, shader);
    context.deleteShader(shader);
  }
  context.linkProgram(program);
  if (!context.getProgramParameter(program, context.LINK_STATUS)) {
    context.deleteProgram(program);
    return null;
  }
  const uniform = (name: string) => context.getUniformLocation(program, name);
  const size = uniform("size");
  const gaze = uniform("gaze");
  const phase = uniform("phase");
  const progress = uniform("progress");
  const dark = uniform("dark");
  const dock = uniform("dock");
  return {
    render(state: InstrumentState, pointerX: number, pointerY: number, cycle: number, fraction: number) {
      context.viewport(0, 0, context.drawingBufferWidth, context.drawingBufferHeight);
      context.useProgram(program);
      context.uniform2f(size, context.drawingBufferWidth, context.drawingBufferHeight);
      context.uniform2f(gaze, pointerX, pointerY);
      context.uniform1f(phase, cycle);
      context.uniform1f(progress, fraction);
      context.uniform1i(dark, Number(state.dark));
      context.uniform1i(dock, state.dock ? 1 : 0);
      context.drawArrays(context.TRIANGLES, 0, 3);
    },
    destroy: () => context.deleteProgram(program),
  };
}

function drawStatic(context: CanvasRenderingContext2D, state: InstrumentState) {
  const radius = state.dock ? 8 : 6.7;
  const fraction = state.fraction ?? 0;
  const sweep = Math.PI * 14 / 9;
  for (let index = 0; !state.dock && index <= 50; index++) {
    context.save();
    context.globalAlpha = (.35 + .65 * Math.min(1, index / 5, (50 - index) / 5)) *
      ((index <= fraction * 50 ? .68 : .21) + (index % 5 ? 0 : .22));
    context.translate(50, 50);
    context.rotate((index / 50 - .5) * sweep);
    context.translate(0, -37);
    context.fillStyle = state.dark ? "#f8f9fb" : "#050608";
    if (index % 5) context.fillRect(-.5, -2, 1, 4);
    else context.fillRect(-.85, -5, 1.7, 10);
    context.restore();
  }
  const angle = (fraction - .5) * sweep;
  const left = state.dock ? 17 : 50 + 37 * Math.sin(angle);
  const top = state.dock ? 16 : 50 - 37 * Math.cos(angle);
  const lens = context.createRadialGradient(left - 2, top - 3, .2, left, top, radius);
  lens.addColorStop(0, "#fff");
  lens.addColorStop(.28, "#c6e9ff");
  lens.addColorStop(.9, "#2465ea");
  lens.addColorStop(1, "#92caff");
  context.fillStyle = lens;
  context.beginPath();
  context.arc(left, top, radius, 0, Math.PI * 2);
  context.fill();
}

function drawReadout(layer: HTMLCanvasElement, state: InstrumentState, fallback: boolean) {
  const context = layer.getContext("2d");
  if (!context) return;
  const size = state.dock ? layer.height / 32 : Math.min(layer.width, layer.height) / 100;
  const width = layer.width / size;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, layer.width, layer.height);
  context.shadowBlur = 0;
  context.shadowColor = "transparent";
  context.setTransform(size, 0, 0, size, state.dock ? 0 : (layer.width - 100 * size) / 2,
    state.dock ? 0 : (layer.height - 100 * size) / 2);
  if (fallback) drawStatic(context, state);
  context.fillStyle = state.dark ? "#f8f9fb" : "#050608";
  context.shadowColor = state.dark ? "#05060860" : "#0506081a";
  context.shadowBlur = 1.5 * size;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = `550 ${state.dock ? (state.readout.length === 3 ? 13 : 16) : 19}px "JetBrains Mono", Consolas, monospace`;
  if (state.vertical) {
    context.translate(width - 20, 16);
    context.rotate(-Math.PI / 2);
    context.fillText(state.readout, 0, .5, 24);
  } else {
    context.fillText(state.readout, state.dock ? width - 20 : 50, state.dock ? 16.5 : 50.5, state.dock ? 24 : 49);
  }
  if (!state.dock) {
    context.strokeStyle = state.dark ? "#a5adb9" : "#626974";
    context.lineWidth = 1.6;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();
    if (state.fraction !== null) {
      context.moveTo(45, 84);
      context.lineTo(48.5, 87.5);
      context.lineTo(55, 80.5);
    } else {
      for (const top of [81, 85, 89]) {
        context.moveTo(45, top);
        context.lineTo(55, top);
      }
    }
    context.stroke();
  }
}

export function mountInstrument(host: HTMLElement, optics: HTMLCanvasElement, overlay: HTMLCanvasElement, initial: InstrumentState, pointerHost = host) {
  let state = initial;
  const context = optics.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "low-power" });
  let renderer = context && compileOptics(context);
  let frame = 0;
  let elapsed = 0;
  let last = 0;
  let touched = false;
  let targetX = 0;
  let targetY = 0;
  let pointerX = 0;
  let pointerY = 0;
  let pressure = { position: 0, velocity: 0 };
  let marker = { position: state.fraction ?? 0, velocity: 0 };
  let intersecting = true;
  let disposed = false;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const visible = () => !disposed && intersecting && !document.hidden;
  const animate = (now: number) => {
    frame = 0;
    if (!renderer || !visible()) return;
    const seconds = last ? Math.min((now - last) / 1000, .05) : 0;
    last = now;
    const staticView = reduced.matches;
    elapsed = staticView ? 0 : (elapsed + seconds) % 5;
    const cycle = elapsed * Math.PI * 2 / 5;
    const target = state.fraction ?? 0;
    marker = staticView ? { position: target, velocity: 0 } : springStep(marker.position, marker.velocity, target, seconds);
    pressure = springStep(pressure.position, pressure.velocity, touched ? 1 : 0, seconds);
    pointerX = dampPointer(pointerX, targetX, seconds);
    pointerY = dampPointer(pointerY, targetY, seconds);
    const weight = staticView ? 0 : pressure.position;
    renderer.render(state, pointerX * weight, pointerY * weight, cycle, marker.position);
    if (!staticView) frame = requestAnimationFrame(animate);
  };
  const refresh = () => {
    cancelAnimationFrame(frame);
    frame = last = 0;
    if (!visible() || !host.clientWidth || !host.clientHeight) return;
    const scale = Math.min(3, window.devicePixelRatio || 1);
    const logicalWidth = host.clientWidth;
    const logicalHeight = host.clientHeight;
    for (const layer of [optics, overlay]) {
      const density = layer === overlay ? Math.max(2, scale) : scale;
      const width = Math.max(1, Math.round(logicalWidth * density));
      const height = Math.max(1, Math.round(logicalHeight * density));
      if (layer.width !== width) layer.width = width;
      if (layer.height !== height) layer.height = height;
    }
    optics.style.visibility = renderer ? "visible" : "hidden";
    host.dataset.renderer = renderer ? "webgl2" : "canvas2d";
    drawReadout(overlay, state, !renderer);
    if (renderer) frame = requestAnimationFrame(animate);
  };
  const pointer = (event: PointerEvent) => {
    if (state.dock && !event.buttons) return;
    const bounds = host.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const horizontal = Math.max(-1, Math.min(1, (event.clientX - bounds.left) * 2 / bounds.width - 1));
    const vertical = Math.max(-1, Math.min(1, (event.clientY - bounds.top) * 2 / bounds.height - 1));
    targetX = state.vertical ? vertical : horizontal;
    targetY = state.vertical ? -horizontal : vertical;
    touched = true;
  };
  const release = () => { touched = false; };
  const lost = (event: Event) => {
    event.preventDefault();
    renderer = null;
    refresh();
  };
  const restored = () => {
    renderer = context && compileOptics(context);
    refresh();
  };
  const resize = new ResizeObserver(refresh);
  const exposure = new IntersectionObserver(entries => {
    intersecting = entries[0]?.isIntersecting ?? false;
    refresh();
  });
  resize.observe(host);
  exposure.observe(host);
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  pointerHost.addEventListener("pointermove", pointer, options);
  pointerHost.addEventListener("pointerdown", pointer, options);
  for (const event of ["pointerleave", "pointercancel", "pointerup"]) pointerHost.addEventListener(event, release, options);
  optics.addEventListener("webglcontextlost", lost, options);
  optics.addEventListener("webglcontextrestored", restored, options);
  document.addEventListener("visibilitychange", refresh, options);
  window.addEventListener("resize", refresh, options);
  reduced.addEventListener("change", refresh, options);
  void document.fonts.load('550 19px "JetBrains Mono"').then(refresh, refresh);
  refresh();
  return {
    update(next: InstrumentState) {
      state = next;
      refresh();
    },
    destroy() {
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      exposure.disconnect();
      listeners.abort();
      renderer?.destroy();
    },
  };
}
