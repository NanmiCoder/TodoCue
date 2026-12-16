// Animated GIF encoder with no dependencies, so the README clips can be rebuilt without FFmpeg.
// One global palette (median cut over a 15-bit histogram of every frame), each frame stored as the
// rectangle that changed since the previous one, LZW-compressed. Frames are RGBA buffers; `delay`
// is in hundredths of a second.
export function encodeGif(frames, { loop = 0 } = {}) {
  const { width, height } = frames[0];
  const hist = new Uint32Array(32768);
  for (const f of frames) for (let i = 0; i < f.rgba.length; i += 16) hist[((f.rgba[i] >> 3) << 10) | ((f.rgba[i + 1] >> 3) << 5) | (f.rgba[i + 2] >> 3)]++;
  let boxes = [[...hist.keys()].filter((k) => hist[k])];
  const ch = (k, c) => (k >> (10 - 5 * c)) & 31;
  while (boxes.length < 256) {
    let best = -1, bestRange = 0, bestCh = 0;
    boxes.forEach((b, i) => { if (b.length < 2) return; for (let c = 0; c < 3; c++) { let lo = 31, hi = 0; for (const k of b) { const v = ch(k, c); if (v < lo) lo = v; if (v > hi) hi = v; } const score = (hi - lo) * Math.log2(1 + b.reduce((s, k) => s + hist[k], 0)); if (score > bestRange) { bestRange = score; best = i; bestCh = c; } } });
    if (best < 0) break;
    const b = boxes[best].sort((x, y) => ch(x, bestCh) - ch(y, bestCh));
    const total = b.reduce((s, k) => s + hist[k], 0); let acc = 0, cut = 1;
    for (let i = 0; i < b.length - 1; i++) { acc += hist[b[i]]; if (acc >= total / 2) { cut = i + 1; break; } }
    boxes.splice(best, 1, b.slice(0, cut), b.slice(cut));
  }
  const palette = boxes.map((b) => { let r = 0, g = 0, bl = 0, n = 0; for (const k of b) { const w = hist[k]; r += (ch(k, 0) * 8 + 4) * w; g += (ch(k, 1) * 8 + 4) * w; bl += (ch(k, 2) * 8 + 4) * w; n += w; } return [Math.round(r / n), Math.round(g / n), Math.round(bl / n)]; });
  while (palette.length < 256) palette.push([0, 0, 0]);
  const lut = new Int16Array(32768).fill(-1);
  const index = (r, g, b) => { const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3); if (lut[k] >= 0) return lut[k]; let bi = 0, bd = Infinity; const R = (r & 0xf8) + 4, G = (g & 0xf8) + 4, B = (b & 0xf8) + 4; for (let i = 0; i < 256; i++) { const p = palette[i], d = (p[0] - R) ** 2 * 2 + (p[1] - G) ** 2 * 3 + (p[2] - B) ** 2; if (d < bd) { bd = d; bi = i; } } return (lut[k] = bi); };
  const out = [];
  const u16 = (v) => out.push(v & 255, (v >> 8) & 255);
  out.push(...Buffer.from("GIF89a")); u16(width); u16(height); out.push(0xf7, 0, 0);
  for (const p of palette) out.push(...p);
  out.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1); u16(loop); out.push(0);
  let prev = null;
  for (const f of frames) {
    const idx = new Uint8Array(width * height);
    for (let i = 0, j = 0; j < idx.length; i += 4, j++) idx[j] = index(f.rgba[i], f.rgba[i + 1], f.rgba[i + 2]);
    let x0 = 0, y0 = 0, x1 = width - 1, y1 = height - 1;
    if (prev) {
      x0 = width; y0 = height; x1 = -1; y1 = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (idx[y * width + x] !== prev[y * width + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0) { x0 = y0 = 0; x1 = y1 = 0; }
    }
    prev = idx;
    out.push(0x21, 0xf9, 4, 4); u16(Math.max(2, Math.round(f.delay ?? 4))); out.push(0, 0);
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    out.push(0x2c); u16(x0); u16(y0); u16(w); u16(h); out.push(0);
    const px = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) px.set(idx.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + w), y * w);
    out.push(8); const data = lzw(px); for (let i = 0; i < data.length; i += 255) { const n = Math.min(255, data.length - i); out.push(n); for (let k = 0; k < n; k++) out.push(data[i + k]); } out.push(0);
  }
  out.push(0x3b);
  return Buffer.from(out);
}
function lzw(px) {
  const clear = 256, eoi = 257; let size = 9, next = 258; const dict = new Map(); const bytes = []; let acc = 0, bits = 0;
  const emit = (code) => { acc |= code << bits; bits += size; while (bits >= 8) { bytes.push(acc & 255); acc >>>= 8; bits -= 8; } };
  emit(clear); let w = px[0];
  for (let i = 1; i < px.length; i++) { const k = px[i], key = w * 256 + k; const hit = dict.get(key); if (hit !== undefined) { w = hit; continue; } emit(w); if (next < 4096) { dict.set(key, next++); if (next > (1 << size) && size < 12) size++; } else { emit(clear); dict.clear(); size = 9; next = 258; } w = k; }
  emit(w); emit(eoi); if (bits > 0) bytes.push(acc & 255); return bytes;
}
