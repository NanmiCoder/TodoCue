import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { validateVersion } from "./release.mjs";

export function windowsInstallerPlan(version, arch, args = []) {
  validateVersion(version);
  if (!["x64", "arm64"].includes(arch)) throw new Error("Unsupported Windows architecture");
  const onlineOnly = args.includes("--online-only");
  const offlineOnly = args.includes("--offline-only");
  if (onlineOnly && offlineOnly) throw new Error("Select only one Windows installer mode");
  if ((onlineOnly || offlineOnly) && args.includes("--release")) throw new Error("Releases require both Windows installers");
  const prefix = `TodoCue-${version}-Windows-${arch}`;
  return [
    ...offlineOnly ? [] : [{ name: `${prefix}-online-setup.exe`, mode: "embedBootstrapper" }],
    ...onlineOnly ? [] : [{ name: `${prefix}-setup.exe`, mode: "offlineInstaller" }],
  ];
}

function windowsConfig(mode) {
  return {
    bundle: {
      active: true,
      targets: ["nsis"],
      resources: { "target/staged/runtime/": "runtime/", "target/staged/skills/": "skills/" },
      externalBin: ["target/staged/binaries/todocue-cli", "target/staged/binaries/todocue-runtime", "target/staged/binaries/TodoCueNotifier"],
      windows: {
        allowDowngrades: false,
        webviewInstallMode: { type: mode },
        nsis: { installMode: "currentUser", installerHooks: "windows-hooks.nsh", languages: ["English", "SimpChinese"] },
      },
    },
  };
}

export async function buildWindowsInstallers({ root, target, npm, plan, run = runWindowsBundler }) {
  const directory = path.join(root, "apps/desktop/src-tauri/target");
  const output = path.join(directory, target, "release/bundle/nsis");
  const releaseOut = path.join(root, "apps/desktop/build");
  const staged = fs.mkdtempSync(path.join(directory, "installers-"));
  try {
    for (const [index, { mode, name }] of plan.entries()) {
      fs.writeFileSync(path.join(directory, "windows-config.json"), JSON.stringify(windowsConfig(mode), null, 2));
      fs.rmSync(output, { recursive: true, force: true });
      await run(process.execPath, [npm, "run", "tauri", "--workspace", "@todocue/desktop", "--", index === 0 ? "build" : "bundle",
        "--target", target, "--config", "src-tauri/target/windows-config.json"], { cwd: root });
      const installers = fs.readdirSync(output).filter(file => file.endsWith(".exe"));
      if (installers.length !== 1) throw new Error(`Expected exactly one Windows installer for ${mode}`);
      const file = path.join(staged, name);
      fs.copyFileSync(path.join(output, installers[0]), file);
      if (!fs.statSync(file).size) throw new Error(`Empty installer: ${name}`);
      const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      fs.writeFileSync(`${file}.sha256`, `${digest}  ${name}\n`);
    }
    if (plan.length === 2 && fs.statSync(path.join(staged, plan[0].name)).size >= fs.statSync(path.join(staged, plan[1].name)).size) {
      throw new Error("Online installer must be smaller than the full offline installer");
    }
    fs.mkdirSync(releaseOut, { recursive: true });
    for (const { name } of plan) {
      for (const file of [name, `${name}.sha256`]) fs.copyFileSync(path.join(staged, file), path.join(releaseOut, file));
      console.log(`Windows installer: ${path.join(releaseOut, name)}`);
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

/** Retry Tauri's observed WebView2 transport failure, never compile/hash/NSIS errors. */
export async function runWindowsBundler(command, args, { cwd, attempts = 3, retryDelayMs = 2000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let tail = "";
    const result = await new Promise((resolve, reject) => {
      const child = spawn(command, args, { cwd, stdio: ["inherit", "pipe", "pipe"] });
      const output = (stream, chunk) => {
        stream.write(chunk);
        tail = (tail + chunk.toString()).slice(-64 * 1024);
      };
      child.stdout.on("data", chunk => output(process.stdout, chunk));
      child.stderr.on("data", chunk => output(process.stderr, chunk));
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (result.code === 0) return;
    const transient = /failed to bundle project:[^\r\n]*\bPeer disconnected\b/.test(tail);
    if (!result.signal && transient && attempt < attempts) {
      console.warn(`Tauri download disconnected; retrying bundle (${attempt + 1}/${attempts})`);
      await setTimeout(retryDelayMs * attempt);
      continue;
    }
    const error = new Error(`Windows bundler failed (exit ${result.code ?? result.signal})`);
    Object.assign(error, result);
    throw error;
  }
}
