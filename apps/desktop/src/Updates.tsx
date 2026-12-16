import { useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { RUNTIME_VERSION } from "@todocue/shared";
import { platform } from "./platform.js";
import type { WorkspaceProps } from "./workspace.js";
import "./updates.css";

interface Release {
  latestVersion: string;
  available: boolean;
  notes: string;
}

type Check = "idle" | "checking" | "failed" | "invalid" | Release;

export function Updates(props: WorkspaceProps) {
  const en = props.language === "en";
  const supported = platform === "windows" && isTauri();
  const [check, setCheck] = useState<Check>("idle");
  const [browserFailed, setBrowserFailed] = useState(false);
  const release = typeof check === "object" ? check : undefined;
  const failed = check === "invalid" || check === "failed";

  async function checkNow() {
    if (!supported || check === "checking") return;
    setCheck("checking");
    try {
      setCheck(await invoke<Release>("check_for_updates"));
    } catch (error) {
      setCheck(error === "invalid-release" ? "invalid" : "failed");
    }
  }

  async function openReleases() {
    setBrowserFailed(false);
    try {
      await invoke("open_release_page");
    } catch {
      setBrowserFailed(true);
    }
  }

  function status() {
    if (!supported) return en ? "Check for updates in the Windows app." : "请在 Windows 客户端中检查更新。";
    if (check === "checking") return en ? "Checking GitHub…" : "正在查询 GitHub…";
    if (check === "invalid") return en ? "Invalid release information. Keep using this version." : "发布信息未通过校验，请继续使用当前版本。";
    if (failed) return en ? "Couldn’t reach GitHub. Keep using TodoCue and try again later." : "暂时无法查询 GitHub。可继续使用当前版本，稍后重试。";
    if (!release) return en ? "Checks GitHub only when you ask. Nothing is installed automatically." : "仅在你点击时查询 GitHub，不会自动下载安装。";
    if (release.available) return en ? `Version ${release.latestVersion} is available.` : `发现新版本 ${release.latestVersion}。`;
    if (release.latestVersion === RUNTIME_VERSION) return en ? "You’re up to date." : "已是最新正式版。";
    return en ? "Your build is newer than the published release. Keep this version." : "当前版本比公开正式版更新，无需降级。";
  }

  return (
    <section className="updates" aria-label={en ? "Updates" : "版本更新"}>
      <div className="updates-overview">
        <span>{en ? "Installed version" : "当前版本"}</span>
        <h2>TodoCue {RUNTIME_VERSION}</h2>
        <p role="status">{status()}</p>
        {supported && (
          <button type="button" disabled={check === "checking"} onClick={checkNow}>
            {failed ? (en ? "Try again" : "重新检查") : (en ? "Check for updates" : "检查更新")}
          </button>
        )}
      </div>
      {release && (release.available || release.latestVersion === RUNTIME_VERSION) && (
        <details className="updates-notes" open={release.available}>
          <summary>{en ? "Release notes" : "版本说明"} · {release.latestVersion}</summary>
          <p dir="auto">{release.notes || (en ? "See GitHub for details." : "详情请查看官方发布页。")}</p>
        </details>
      )}
      <h3>{en ? "Manual update" : "手动更新"}</h3>
      <p>{en
        ? "Windows installers are unsigned. Download only from NanmiCoder/TodoCue and compare the installer’s SHA-256 with SHA256SUMS before running it."
        : "Windows 安装包未签名。仅从 NanmiCoder/TodoCue 官方发布页下载，运行前请核对安装包的 SHA-256 与 SHA256SUMS 是否一致。"}</p>
      {supported && <button type="button" onClick={openReleases}>{en ? "Open GitHub releases ↗" : "打开官方发布页 ↗"}</button>}
      {browserFailed && <p role="alert">{en ? "Couldn’t open your browser. Copy the address:" : "未能打开浏览器，请复制地址："}</p>}
      {(!supported || browserFailed) && <code>https://github.com/NanmiCoder/TodoCue/releases</code>}
      <details>
        <summary>{en ? "Installation and recovery" : "安装与失败回退"}</summary>
        <ol>
          <li>{en ? "Quit TodoCue, stop the background service and back up your entire data folder. Keep the current installer." : "退出应用、停止后台服务，完整备份数据目录，并保留当前版本的安装包。"}</li>
          <li>{en ? "Choose x64 or ARM64. The smaller -online-setup.exe needs internet if WebView2 is missing. If that fails, use the full installer without -online." : "选择对应的 x64 或 ARM64 包。缺少 WebView2 时，精简包（-online-setup.exe）需要联网，失败可换用不带 -online 的完整离线包。"}</li>
          <li>{en ? "To roll back, uninstall the newer app without deleting data. Restore a copy of the pre-update backup before launching the previous verified build. Never open migrated data with older software." : "如需回退，卸载新版时保留数据，恢复升级前的备份副本后再启动已核验的原版本。不要用旧版直接打开已迁移的数据。"}</li>
        </ol>
      </details>
    </section>
  );
}
