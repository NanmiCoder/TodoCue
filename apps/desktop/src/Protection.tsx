import { useCallback, useEffect, useRef, useState } from "react";
import type { Task } from "@todocue/shared";
import { errorCode } from "./errors.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./protection.css";

type Trashed = Pick<Task, "id" | "title" | "project" | "version"> & { deletedAt: string; attachmentCount: number };
interface Backup {
  id: string;
  createdAt: string;
  kind: "auto" | "manual" | "safety" | "migration";
  size: number;
}
interface Snapshot {
  trash: Trashed[];
  backups: Backup[];
  available: boolean;
  focusActive: boolean;
  autoError: boolean;
  revision: string;
}
type Selection = { purge: Trashed } | { backup: Backup; revision: string };

export function Protection(props: WorkspaceProps) {
  const en = props.language === "en";
  const [data, setData] = useState<Snapshot>();
  const [selection, select] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>();
  const generation = useRef(0);
  const loading = useRef(false);
  const reload = useCallback(async () => {
    const request = ++generation.current;
    try {
      const current = await workspaceRequest<Snapshot>("GET", "/protection");
      if (generation.current !== request) return;
      setData(current);
      setLoadFailed(false);
    } catch {
      if (generation.current === request) setLoadFailed(true);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => { generation.current++; };
  }, [reload, props.board.ordering.revision]);

  const when = (instant: string) => new Date(instant).toLocaleString(props.language);
  const kinds = en ? { auto: "Automatic", manual: "Manual", safety: "Before restore", migration: "Before upgrade" }
    : { auto: "自动", manual: "手动", safety: "恢复前", migration: "升级前" };
  const label = (backup: Backup) => `${kinds[backup.kind]} · ${when(backup.createdAt)}`;
  const choose = (item: Selection) => {
    setNotice(undefined);
    select(item);
  };

  async function perform(method: string, path: string, body: unknown, success: string) {
    if (loading.current) return;
    loading.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await workspaceRequest(method, path, body);
      setNotice({ text: success });
      if (path !== "/backups") props.refresh();
    } catch (error) {
      const code = errorCode(error);
      const changed = code === "INVALID_STATE" || code === "VERSION_CONFLICT" || code === "NOT_FOUND";
      const invalid = code === "VALIDATION_ERROR";
      const text = changed
        ? (en ? "The data changed or the app is busy. Check the list and try again." : "数据有变化或应用正忙，请核对列表后重试。")
        : invalid ? (en ? "Invalid or incompatible backup. Nothing was replaced." : "备份损坏或版本不兼容，未替换数据。")
        : (en ? "Couldn’t complete the operation. Check local storage and refresh." : "操作未完成，请检查本地存储空间并刷新。");
      setNotice({ text, failed: true });
    } finally {
      select(undefined);
      await reload();
      loading.current = false;
      setBusy(false);
    }
  }

  function confirm() {
    if (!selection) return;
    if ("purge" in selection) {
      const { id, version } = selection.purge;
      void perform("DELETE", `/trash/${encodeURIComponent(id)}`, { expectedVersion: version, confirm: true },
        en ? "Removed from Trash." : "已从回收站彻底删除。");
    } else {
      void perform("POST", `/backups/${encodeURIComponent(selection.backup.id)}/restore`, { revision: selection.revision, confirm: true },
        en ? "Restored. Your previous data is saved under Before restore." : "已恢复，原数据已另存为「恢复前」备份。");
    }
  }

  const disabled = busy || !!selection || loadFailed;
  return (
    <section className="protection" aria-label={en ? "Data protection" : "数据保护"} aria-busy={busy}>
      <div className="protection-heading">
        <h2>{en ? "Trash" : "回收站"}{data && ` · ${data.trash.length}`}</h2>
        <button type="button" disabled={busy} onClick={() => { select(undefined); void reload(); }}>{en ? "Refresh" : "刷新"}</button>
      </div>
      {loadFailed && <p role="alert">{en ? "Couldn’t load the list. Refresh to retry." : "读取失败，请刷新重试。"}</p>}
      {!data && !loadFailed && <p role="status">{en ? "Loading…" : "正在加载…"}</p>}
      {busy && <p role="status">{en ? "Working…" : "正在处理…"}</p>}
      {notice && <p role={notice.failed ? "alert" : "status"}>{notice.text}</p>}
      {data && <>
        {data.trash.length === 0 && <p>{en ? "Trash is empty." : "回收站是空的。"}</p>}
        {data.trash.length > 0 && <p>{en ? "Tasks are permanently deleted after 7 days in Trash. Restoring a task won’t replay past reminders or reactivate event waits." : "任务在回收站保留 7 天后会被彻底删除。还原任务不会补发过期提醒，也不会重新启用事件等待。"}</p>}
        <ul className="protection-list">
          {data.trash.map((task) => (
            <li key={task.id}>
              <div className="protection-item">
                <strong dir="auto">{task.title}</strong>
                <small>{task.project && `${task.project} · `}{when(task.deletedAt)}{task.attachmentCount > 0 &&
                  ` · ${en ? "Files" : "附件"} ${task.attachmentCount}`}</small>
              </div>
              <button type="button" disabled={disabled} onClick={() => void perform("POST", `/trash/${encodeURIComponent(task.id)}/restore`,
                { expectedVersion: task.version }, en ? "Task restored." : "任务已还原。")}>{en ? "Restore" : "还原"}</button>
              <button type="button" disabled={disabled} onClick={() => choose({ purge: task })}>{en ? "Delete…" : "彻底删除…"}</button>
            </li>
          ))}
        </ul>
        <div className="protection-heading">
          <h2>{en ? "Local backups" : "本地备份"}</h2>
          <button type="button" className="protection-primary" disabled={disabled || !data.available}
            onClick={() => void perform("POST", "/backups", {}, en ? "Backup saved." : "已创建本地备份。")}>{en ? "Back up now" : "立即备份"}</button>
        </div>
        <p>{en ? "Changes are backed up locally at most once every 24 hours. The latest 7 automatic backups are kept." : "有变更时每 24 小时最多自动备份一次，保留最近 7 份自动备份。"}</p>
        <p>{en ? "Restore replaces tasks, attachments, checklists, workflow context, logged focus time, deferral counts, ordering, Trash, series and reminders. App settings, templates, event waits, live timers and separate workspace files are excluded." : "恢复会替换任务、附件、清单、工作流上下文、已记录的专注时长、推迟次数、排序、回收站、重复系列和提醒。不恢复应用设置、模板、事件等待、运行中的计时器和独立工作区文件。"}</p>
        {data.focusActive && <p role="status">{en ? "Finish the active focus session and refresh before restoring a backup." : "恢复备份前，请先结束当前专注计时并刷新。"}</p>}
        {!data.available && <p role="alert">{en ? "Local backups unavailable. Check folder permissions." : "本地备份不可用，请检查目录权限。"}</p>}
        {data.autoError && <p role="alert">{en ? "Automatic backup failed. Check storage and try a manual backup." : "自动备份失败，请检查存储空间并尝试手动备份。"}</p>}
        {data.available && !data.backups.length && <p>{en ? "No backups yet." : "暂无备份。"}</p>}
        <ul className="protection-list">
          {data.backups.map((backup) => (
            <li key={backup.id}>
              <div className="protection-item">
                <strong>{label(backup)}</strong>
                <small>{backup.size < 1048576 ? `${Math.ceil(backup.size / 1024)} KB` : `${(backup.size / 1048576).toFixed(1)} MB`}</small>
              </div>
              <button type="button" disabled={disabled || data.focusActive} onClick={() => choose({ backup, revision: data.revision })}>{en ? "Restore…" : "恢复…"}</button>
            </li>
          ))}
        </ul>
      </>}
      {selection && <div className="protection-confirm" role="group" aria-labelledby="protection-warning">
        <strong id="protection-warning">{"purge" in selection
          ? (en ? `Permanently delete “${selection.purge.title}” and its files?` : `彻底删除「${selection.purge.title}」和附件？`)
          : (en ? `Replace current data with ${label(selection.backup)}?` : `用「${label(selection.backup)}」替换当前数据？`)}</strong>
        <p>{"purge" in selection
          ? (en ? "This can’t be undone in Trash. Older backups may still contain it." : "此操作无法从回收站撤销，旧备份仍可能包含该任务。")
          : (en ? "A safety backup is required first. Past reminders won’t replay." : "系统会先备份当前数据，备份成功才会恢复。不会补发过期提醒。")}</p>
        <button type="button" autoFocus disabled={busy} onClick={() => select(undefined)}>{en ? "Cancel" : "取消"}</button>
        <button type="button" className="protection-primary" disabled={busy || loadFailed} onClick={confirm}>{"purge" in selection
          ? (en ? "Delete forever" : "确认彻底删除") : (en ? "Replace data" : "确认替换数据")}</button>
      </div>}
    </section>
  );
}
