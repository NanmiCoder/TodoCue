import { useEffect, useState } from "react";
import type { ActivityEntry, Task } from "@todocue/shared";
import { activityBatches, activityVerb, isAgentOrigin, originLabel } from "./activityLog.js";
import { client } from "./bridge.js";
import { instantLabel } from "./dates.js";
import { Icon } from "./icons.js";
import type { WorkspaceProps } from "./workspace.js";

/**
 * What the CLI and AI clients (MCP) changed, in batches, newest first. A batch's new tasks that are
 * still there can be moved to the Trash in one step (recoverable for 7 days).
 */
export function Activity({ board, language, refresh, openTask }: WorkspaceProps) {
  const en = language === "en";
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<boolean | null>(null);
  useEffect(() => { client.agentReview().then((value) => setReview(value.enabled), () => setReview(null)); }, []);
  const toggleReview = async () => {
    if (review === null) return;
    const next = !review;
    setReview(next);
    try { setReview((await client.setAgentReview(next)).enabled); }
    catch (failure) { setReview(!next); setError(String(failure)); }
  };
  useEffect(() => {
    let live = true;
    client.activity(300).then((result) => { if (live) setEntries(result.entries); }, (failure) => { if (live) setError(String(failure)); });
    return () => { live = false; };
  }, [board]);
  const tasks = new Map<string, Task>([...board.all, ...board.today.completed].map((task) => [task.id, task]));
  const when = (at: string) => instantLabel(at, board.context.timezone, language, board.context.today);

  const undoBatch = async (key: string, created: Task[]) => {
    setBusy(key);
    setNotice(null);
    let moved = 0;
    try {
      for (const task of created) {
        await client.deleteTask(task.id, { expectedVersion: task.version });
        moved++;
      }
      setNotice(en ? `Moved ${moved} tasks to the Trash. Restore them from Trash & backups within 7 days.`
        : `已把 ${moved} 项移入回收站，7 天内可在「回收站与备份」恢复。`);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  if (error) return <p role="alert" className="tool-status">{error}</p>;
  if (!entries) return <p role="status" className="tool-status">{en ? "Loading…" : "正在载入…"}</p>;
  const batches = activityBatches(entries);
  return (
    <div className="tool-page activity-page">
      <p className="activity-intro">
        {en ? "Changes made by AI assistants (through MCP) and the command line. Your own edits in the app are not listed."
          : "这里列出 AI 助手（通过 MCP）和命令行做的改动，你自己在应用里的操作不会出现。"}
      </p>
      {review !== null && (
        <label className="activity-review">
          <span>
            <strong>{en ? "Confirm what AI adds" : "AI 新建的任务先让我确认"}</strong>
            <small>{en ? "New tasks from AI assistants wait at the top of the panel until you keep them. Their reminders still arrive."
              : "AI 助手新建的任务先放在面板顶部，你点「保留」后才进入列表；提醒照常送达。"}</small>
          </span>
          <input type="checkbox" role="switch" checked={review} onChange={() => void toggleReview()} />
        </label>
      )}
      {notice && <p role="status" className="activity-notice">{notice}</p>}
      {!batches.length && (
        <div className="activity-empty">
          <Icon name="sparkle" size={22} />
          <strong>{en ? "Nothing yet" : "还没有记录"}</strong>
          <span>{en ? "When an assistant adds or edits tasks, it shows up here." : "AI 助手新建或修改任务后会出现在这里。"}</span>
        </div>
      )}
      {batches.map((batch) => {
        const key = `${batch.origin}:${batch.entries[0]!.id}`;
        const created = [...new Set(batch.entries.filter((e) => e.action === "create" && e.taskId).map((e) => e.taskId!))]
          .map((id) => tasks.get(id)).filter((task): task is Task => !!task);
        const counts = new Map<string, number>();
        for (const entry of batch.entries) counts.set(entry.action, (counts.get(entry.action) ?? 0) + 1);
        return (
          <section key={key} className="activity-batch">
            <header>
              <span className={`activity-origin ${isAgentOrigin(batch.origin) ? "is-agent" : ""}`}>
                <Icon name={isAgentOrigin(batch.origin) ? "sparkle" : "keyboard"} size={13} />
              </span>
              <div>
                <strong>{originLabel(batch.origin, language)}</strong>
                <span>
                  {when(batch.from)}{when(batch.from) !== when(batch.to) && ` – ${when(batch.to).replace(/^.* /, "")}`}
                  {" · "}
                  {[...counts].map(([action, n]) => `${activityVerb(action, language)} ${n}`).join(en ? ", " : "，")}
                </span>
              </div>
            </header>
            <ul>
              {batch.entries.slice().reverse().map((entry) => {
                const task = entry.taskId ? tasks.get(entry.taskId) : undefined;
                return (
                  <li key={entry.id}>
                    <span className="activity-verb">{activityVerb(entry.action, language)}</span>
                    {task ? (
                      <button type="button" className="activity-title" onClick={() => openTask(task)}>{task.title}</button>
                    ) : (
                      <span className="activity-title is-gone">{entry.title ?? (en ? "(no task)" : "（无任务）")}</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {created.length > 0 && (
              <button type="button" className="activity-undo" disabled={!!busy} onClick={() => void undoBatch(key, created)}>
                <Icon name="trash" size={13} />
                {busy === key ? (en ? "Moving…" : "正在移入…")
                  : en ? `Undo the ${created.length} new tasks` : `撤销这批新建的 ${created.length} 项`}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
