// Run after the Windows native_interaction_clips test with TODOCUE_EDGE_CLIPS set.
// FFmpeg reads local, premultiplied BGRA frames. No desktop capture or live data.
// Without FFmpeg, --gif still works: scripts/gif-encoder.mjs writes the GIF (and no WebP).
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeGif } from "./gif-encoder.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.resolve(process.env.TODOCUE_EDGE_CLIPS ?? path.join(root, "apps/desktop/src-tauri/target/compact-clips"));
const destination = process.argv.slice(2).find(arg => !arg.startsWith("--"));
const output = path.resolve(destination ?? path.join(root, "assets/readme"));
const gif = process.argv.includes("--gif");
const ffmpegMissing = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).error !== undefined;
if (ffmpegMissing && !gif) throw Error("FFmpeg is required for WebP output; pass --gif to write GIFs without it");
fs.mkdirSync(output, { recursive: true });

// Both native layers already contain their alpha-weighted color channels.
function composite(dst, stride, x, y, src, start, width, height) {
  for (let row = 0; row < height; row++) {
    let i = 4 * ((y + row) * stride + x);
    for (let col = 0; col < width; col++, i += 4, start += 4) {
      const left = (255 - src[start + 3]) / 255;
      if (left === 1) continue;
      for (let c = 0; c < 3; c++) dst[i + c] = Math.min(255, src[start + c] + Math.round(left * dst[i + c]));
    }
  }
}

function paper(width, height) {
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      const light = .55 * x / width + .45 * y / height;
      pixels[i] = 255 - Math.round(8 * light);
      pixels[i + 1] = 249 - Math.round(12 * light);
      pixels[i + 2] = 242 - Math.round(16 * light);
    }
  }
  return pixels;
}

// A small demonstration pointer and a short signal-orange halo (BGRA) mark a click. Coordinates
// come from the same input samples that the native hit tests consumed.
const outline = [[0,0], [0,17], [4,13], [7.2,20], [10.5,18.5], [7.2,11.6], [13.6,11.6], [0,0]];
function arrow(x, y) {
  let inside = false, distance = Infinity;
  for (let i = 1; i < outline.length; i++) {
    const [a,b] = outline[i-1], [u,v] = outline[i];
    const dx = u-a, dy = v-b;
    if ((y > b) !== (y > v) && x < a + dx * (y - b) / dy) inside = !inside;
    const t = Math.max(0, Math.min(1, ((x-a)*dx+(y-b)*dy)/(dx*dx+dy*dy)));
    distance = Math.min(distance, Math.hypot(x-a-t*dx, y-b-t*dy));
  }
  return inside ? -distance : distance;
}
function drawPointer(buf, width, height, x, y, age, scale) {
  const clamp = n => Math.max(0, Math.min(1,n));
  const blend = (i, color, coverage) => {
    if (coverage > 0) for (let c=0; c<3; c++) buf[i+c] += Math.round((color[c]-buf[i+c])*clamp(coverage));
  };
  for (let row = Math.max(0,y-22*scale); row < Math.min(height,y+24*scale); row++) {
    for (let col = Math.max(0,x-22*scale); col < Math.min(width,x+22*scale); col++) {
      const i = 4 * (row * width + col);
      const dx = (col+.5-x)/scale, dy = (row+.5-y)/scale;
      if (age < 320) {
        const radius = 3 + 16 * (1 - (1-age/320)**2);
        const amount = 1 - age/320;
        blend(i, [46,106,242], amount * clamp((1.2 - Math.abs(Math.hypot(dx, dy) - radius)) * scale));
      }
      if (dx < -3 || dy < -3 || dx > 17) continue;
      const d = arrow(dx,dy);
      blend(i, [22,16,7], .22 * clamp(1 - d/3));
      blend(i, [255,255,255], (1-d)*scale+.5);
      blend(i, [33,23,15], .5-d*scale);
    }
  }
}

async function encode(name) {
  const { scale, margin, fps, frames } = JSON.parse(fs.readFileSync(path.join(source, name + ".json"), "utf8"));
  const width = (name === "countdown" ? 162 : 432) * scale;
  const height = (name === "countdown" ? 82 : name === "hover" || name === "quick" ? 286 : 196) * scale;
  const top = (name === "countdown" ? 25 : 24) * scale;
  const base = paper(width, height);
  const prefix = path.join(output, "dinggao-" + name);
  const args = ["-hide_banner","-loglevel","error","-y","-f","rawvideo","-pix_fmt","bgra",
    "-s",width+"x"+height,"-r",String(fps),"-i","pipe:0","-an","-c:v","libwebp_anim",
    "-lossless","1","-compression_level","3","-loop","0", prefix+".webp"];
  if (gif) args.push("-vf", "fps=25,scale=640:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
    "-loop","0",prefix+".gif");
  const ffmpeg = ffmpegMissing ? null : spawn("ffmpeg", args, { windowsHide:true, stdio:["pipe","ignore","inherit"] });
  const done = ffmpeg && once(ffmpeg, "close");
  const gifFrames = [];
  let lastClick = -1000, lastImage, backdrop;
  for (const [index,[id,w,h,x,y,click]] of frames.entries()) {
    const time = Math.round(index * 1000 / fps);
    if (click) lastClick = time;
    if (id !== lastImage) {
      const data = fs.readFileSync(path.join(source, name+"-"+id+".bgra"));
      const sw = w + margin*2, sh = h + margin*2;
      if (data.length !== 4*(sw*sh+w*h) || sw>width || sh+top-margin>height) throw Error("Invalid frame: "+name+" "+id);
      backdrop = Buffer.from(base);
      const left = Math.round((width-w)/2);
      composite(backdrop, width, left-margin, top-margin, data, 0, sw, sh);
      composite(backdrop, width, left, top, data, sw*sh*4, w, h);
      lastImage = id;
    }
    const pixels = Buffer.from(backdrop);
    drawPointer(pixels, width, height, width/2+x*scale, top+y*scale, time-lastClick, scale);
    if (ffmpeg) { if (!ffmpeg.stdin.write(pixels)) await once(ffmpeg.stdin,"drain"); }
    else if (index % Math.max(1, Math.round(fps / 25)) === 0) {
      // 25 fps, like the FFmpeg path; BGRA to RGBA.
      const rgba = Buffer.alloc(pixels.length);
      for (let i = 0; i < pixels.length; i += 4) { rgba[i] = pixels[i+2]; rgba[i+1] = pixels[i+1]; rgba[i+2] = pixels[i]; rgba[i+3] = 255; }
      gifFrames.push({ width, height, rgba, delay: 4 });
    }
  }
  if (!ffmpeg) {
    fs.writeFileSync(prefix + ".gif", encodeGif(gifFrames));
    console.log(name, gifFrames.length, width+"x"+height, fs.statSync(prefix+".gif").size);
    return;
  }
  ffmpeg.stdin.end();
  const [code] = await done;
  if (code !== 0) throw Error("FFmpeg exited with "+code);
  console.log(name, frames.length, width+"x"+height, fs.statSync(prefix+".webp").size);
}
const clips = ["hover", "countdown", "arrival", "urgent", "ten", "hour", "custom", "reminders", "complete"];
if (process.argv.includes("--quick")) await encode("quick");
else for (const clip of clips) await encode(clip);
