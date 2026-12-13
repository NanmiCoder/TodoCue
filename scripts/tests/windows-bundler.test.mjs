import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWindowsInstallers, runWindowsBundler, windowsInstallerPlan } from "../windows-bundler.mjs";

test("Windows releases require both installers, previews can select either one", () => {
  for (const arch of ["arm64", "x64"]) {
    const online = { name: `TodoCue-0.10.3-Windows-${arch}-online-setup.exe`, mode: "embedBootstrapper" };
    const offline = { name: `TodoCue-0.10.3-Windows-${arch}-setup.exe`, mode: "offlineInstaller" };
    const plan = (...args) => windowsInstallerPlan("0.10.3", arch, args);
    assert.deepEqual(plan(), [online, offline]);
    assert.deepEqual(plan("--release"), [online, offline]);
    assert.deepEqual(plan("--online-only"), [online]);
    assert.deepEqual(plan("--offline-only"), [offline]);
    assert.throws(() => plan("--online-only", "--offline-only"), /only one/);
    assert.throws(() => plan("--online-only", "--release"), /require both/);
    assert.throws(() => plan("--offline-only", "--release"), /require both/);
  }
  assert.throws(() => windowsInstallerPlan("0.10.3", "ia32"), /architecture/);
});

function installerFixture(context, payloads, args = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-installer-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = "x86_64-pc-windows-msvc";
  const directory = path.join(root, "apps/desktop/src-tauri/target");
  const output = path.join(directory, target, "release/bundle/nsis");
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, "stale.exe"), "cached from another build");
  const calls = [];
  const plan = windowsInstallerPlan("0.10.3", "x64", args);
  const run = async (command, argv, { cwd }) => {
    assert.equal(cwd, root);
    assert.equal(command, process.execPath);
    assert.equal(fs.existsSync(output), false);
    const action = argv[argv.indexOf("--") + 1];
    const config = path.join(root, "apps/desktop", argv[argv.indexOf("--config") + 1]);
    const { bundle } = JSON.parse(fs.readFileSync(config, "utf8"));
    fs.mkdirSync(output, { recursive: true });
    for (const [index, bytes] of payloads[calls.length].entries()) fs.writeFileSync(path.join(output, `setup-${index}.exe`), bytes);
    calls.push({ action, bundle });
  };
  return { plan, calls, out: path.join(root, "apps/desktop/build"), build: () => buildWindowsInstallers({ root, target, npm: "npm", plan, run }) };
}

test("Windows pair shares one app build and preserves independent, named checksums", async context => {
  const payloads = [["small"], ["full offline WebView2"]];
  const { plan, calls, out, build } = installerFixture(context, payloads);
  await build();
  assert.deepEqual(calls.map(({ action }) => action), ["build", "bundle"]);
  assert.equal(calls[0].bundle.windows.allowDowngrades, false);
  assert.equal(calls[0].bundle.windows.nsis.installerHooks, "windows-hooks.nsh");
  assert.deepEqual(calls.map(({ bundle }) => bundle.windows.webviewInstallMode.type), ["embedBootstrapper", "offlineInstaller"]);
  for (const { bundle } of calls) delete bundle.windows.webviewInstallMode;
  assert.deepEqual(calls[0].bundle, calls[1].bundle);
  for (const [index, { name }] of plan.entries()) {
    const bytes = payloads[index][0];
    assert.equal(fs.readFileSync(path.join(out, name), "utf8"), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal(fs.readFileSync(path.join(out, `${name}.sha256`), "utf8"), `${digest}  ${name}\n`);
  }
});

test("Windows offline-only builds are independent of the online bootstrapper", async context => {
  const { calls, build } = installerFixture(context, [["offline"]], ["--offline-only"]);
  await build();
  assert.deepEqual(calls.map(({ action }) => action), ["build"]);
  assert.equal(calls[0].bundle.windows.webviewInstallMode.type, "offlineInstaller");
});

test("Windows pair rejects missing, ambiguous, empty and duplicate outputs before delivery", async context => {
  for (const [output, error] of [[[], /exactly one/], [["one", "two"], /exactly one/], [[""], /Empty/], [["small"], /smaller/]]) {
    const { out, build } = installerFixture(context, [["small"], output]);
    await assert.rejects(build(), error);
    assert.equal(fs.existsSync(out), false);
  }
});

function fixture(t, body) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "todocue-bundler-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, "bundle.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";
const count = fs.existsSync("attempts") ? Number(fs.readFileSync("attempts", "utf8")) : 0;
fs.writeFileSync("attempts", String(count + 1));
${body}`);
  return { cwd, script, count: () => Number(fs.readFileSync(path.join(cwd, "attempts"), "utf8")) };
}

test("Windows bundler resumes after the observed transient download failure", async t => {
  const f = fixture(t, 'if (count === 0) { console.error("failed to bundle project: `Peer disconnected`"); process.exit(1); } fs.writeFileSync("installer.exe", "complete");');
  await runWindowsBundler(process.execPath, [f.script], { cwd: f.cwd, retryDelayMs: 0 });
  assert.equal(f.count(), 2);
  assert.equal(fs.readFileSync(path.join(f.cwd, "installer.exe"), "utf8"), "complete");
});

test("Windows bundler fails once on deterministic errors even if earlier output names a disconnected peer", async t => {
  const f = fixture(t, 'console.log("Peer disconnected fixture"); console.error("failed to bundle project: checksum mismatch"); process.exit(7);');
  await assert.rejects(runWindowsBundler(process.execPath, [f.script], { cwd: f.cwd, retryDelayMs: 0 }), error => error.code === 7);
  assert.equal(f.count(), 1);
});

test("Windows bundler bounds repeated transport failures and propagates failure", async t => {
  const f = fixture(t, 'console.error("failed to bundle project: `Peer disconnected`"); process.exit(1);');
  await assert.rejects(runWindowsBundler(process.execPath, [f.script], { cwd: f.cwd, retryDelayMs: 0 }), error => error.code === 1);
  assert.equal(f.count(), 3);
  assert.equal(fs.existsSync(path.join(f.cwd, "installer.exe")), false);
});
