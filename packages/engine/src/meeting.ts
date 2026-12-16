import { execFile } from "node:child_process";

/**
 * Whether a camera or microphone is in use right now, as a hint that the person is in a meeting.
 * Windows records it per app under the privacy "capability access" store: a key with a start time
 * and no stop time (`LastUsedTimeStop` 0) is in use. Read asynchronously and cached, so the
 * scheduler's tick never waits on it; other platforms always answer false.
 */
export class MeetingProbe {
  private value = false;
  private checkedAt = -Infinity;
  private running = false;
  private readonly platform: NodeJS.Platform;
  private readonly query: (device: "webcam" | "microphone") => Promise<string>;
  private readonly ttlMs: number;

  constructor(opts: { platform?: NodeJS.Platform; query?: (device: "webcam" | "microphone") => Promise<string>; ttlMs?: number } = {}) {
    this.platform = opts.platform ?? process.platform;
    this.query = opts.query ?? readCapabilityStore;
    this.ttlMs = opts.ttlMs ?? 20_000;
  }

  inMeeting(now = Date.now()): boolean {
    if (this.platform !== "win32") return false;
    if (now - this.checkedAt >= this.ttlMs && !this.running) void this.refresh(now);
    return this.value;
  }

  async refresh(now = Date.now()): Promise<boolean> {
    this.running = true;
    try {
      const outputs = await Promise.all((["webcam", "microphone"] as const).map((device) => this.query(device).catch(() => "")));
      this.value = outputs.some(deviceInUse);
    } finally {
      this.checkedAt = now;
      this.running = false;
    }
    return this.value;
  }
}

function readCapabilityStore(device: "webcam" | "microphone"): Promise<string> {
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\${device}`;
  return new Promise((resolve) => {
    execFile("reg.exe", ["query", key, "/s"], { windowsHide: true, timeout: 5000 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

/** `reg query /s` output: true when some app's key has started using the device and not stopped. */
export function deviceInUse(output: string): boolean {
  for (const block of output.split(/\r?\n(?=HKEY_)/)) {
    const start = /LastUsedTimeStart\s+REG_QWORD\s+0x([0-9a-f]+)/i.exec(block);
    const stop = /LastUsedTimeStop\s+REG_QWORD\s+0x([0-9a-f]+)/i.exec(block);
    if (start && stop && BigInt(`0x${start[1]}`) > 0n && BigInt(`0x${stop[1]}`) === 0n) return true;
  }
  return false;
}
