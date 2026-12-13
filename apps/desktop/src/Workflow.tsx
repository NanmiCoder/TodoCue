import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  WorkflowEventKind, workflowUrl,
  type Task, type TaskWorkflow, type WorkflowContext, type WorkflowPatch, type WorkflowWait,
} from "@todocue/shared";
import { copyText, native } from "./bridge.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import {
  parseWorkflowForm, workflowExample, workflowFields, workflowHandoff, workflowKinds, workflowLocation,
} from "./workflowModel.js";
import "./workflow.css";

const statuses: Record<WorkflowWait["status"], [string, string]> = {
  waiting: ["等待中", "Waiting"],
  received: ["已收到事件", "Event received"],
  quiet: ["静默记录，未通知", "Recorded silently"],
  submitted: ["已提交通知", "Notification submitted"],
  failed: ["通知失败，请重新设置等待", "Notification failed. Arm a new wait."],
};

const targets = ["directory", "repository", "branch", "file", "conversationUrl", "webUrl"] as const;
const notes = ["progress", "blockers", "nextStep"] as const;

export function Workflow(props: WorkspaceProps) {
  const { board, task, language, openTask } = props;
  const en = language === "en";
  const [selectedId, setSelectedId] = useState(task?.id);
  const tasks = task && !board.all.some(item => item.id === task.id) ? [task, ...board.all] : board.all;
  const selected = tasks.find(item => item.id === selectedId) ?? tasks.find(item => item.status === "todo") ?? tasks[0];
  useEffect(() => setSelectedId(selected?.id), [selected?.id]);
  useEffect(() => { if (task?.id) setSelectedId(task.id); }, [task?.id]);
  if (!selected) return <p className="workflow-empty">{en ? "Create a task to link your work." : "先创建一项任务，再关联工作上下文。"}</p>;
  return <div className="workflow page-scroll">
    <div className="wf-row">
      <select aria-label={en ? "Task" : "任务"} value={selected.id} onChange={event => setSelectedId(event.target.value)}>
        {tasks.map(item => <option key={item.id} value={item.id}>{item.project ? `${item.project} · ` : ""}{item.title}</option>)}
      </select>
      <button type="button" onClick={() => openTask(selected)}>{en ? "Details" : "详情"}</button>
    </div>
    <TaskPanel key={selected.id} {...props} task={selected} />
  </div>;
}

function TaskPanel({ task, board, language, refresh }: WorkspaceProps & { task: Task }) {
  const en = language === "en";
  const index = en ? 1 : 0;
  const path = `/tasks/${encodeURIComponent(task.id)}/workflow`;
  const [workflow, setWorkflow] = useState<TaskWorkflow>();
  const [draft, setDraft] = useState<WorkflowContext>();
  const [kind, setKind] = useState<WorkflowEventKind>("build");
  const [includeReferences, setIncludeReferences] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [offline, setOffline] = useState(false);
  const [revision, reload] = useState(0);

  useEffect(() => {
    let active = true;
    workspaceRequest<TaskWorkflow>("GET", path).then(result => {
      if (!active) return;
      setWorkflow(previous => !previous || result.version >= previous.version ? result : previous);
      setOffline(false);
    }).catch(() => { if (active) setOffline(true); });
    return () => { active = false; };
  }, [path, board, revision]);

  async function save(patch: Omit<WorkflowPatch, "expectedVersion">) {
    if (!workflow || busy) return;
    setBusy(true);
    setFeedback("");
    try {
      const result = await workspaceRequest<TaskWorkflow>("PATCH", path, { ...patch, expectedVersion: workflow.version });
      setWorkflow(previous => previous && previous.version > result.version ? previous : result);
      if (patch.context) setDraft(undefined);
      setFeedback(en ? "Saved locally" : "已保存在本机");
      refresh();
    } catch {
      setFeedback(en ? "Could not save. Check for changes and retry." : "保存失败，请核对是否有其他修改后重试。");
      reload(value => value + 1);
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string) {
    setFeedback(await copyText(value) ? (en ? "Copied" : "已复制") : (en ? "Clipboard unavailable" : "剪贴板不可用"));
  }

  async function restore(key: typeof targets[number], target: string) {
    const location = key === "file" ? workflowLocation(workflow!.context) : target;
    if (key === "branch" || !native) return copy(location);
    try {
      const kind = workflowUrl(target) ? "https" : key === "file" ? "file" : "directory";
      await invoke("open_workflow_target", { kind, target });
      if (kind === "file") await copy(location);
      else setFeedback("");
    } catch {
      setFeedback(en ? "Cannot open this target. Check its location." : "无法打开，请检查地址、路径和权限。");
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = parseWorkflowForm(new FormData(event.currentTarget));
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0] as keyof WorkflowContext;
      setFeedback(`${workflowFields[field]?.[index] ?? ""} · ${en ? "Check the value" : "请检查填写的内容"}`);
      event.currentTarget.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
      return;
    }
    void save({ context: parsed.data });
  }

  const retry = <button type="button" onClick={() => reload(value => value + 1)}>{en ? "Unavailable · Retry" : "暂时无法加载 · 重试"}</button>;
  if (!workflow) return offline ? retry : <small>{en ? "Loading…" : "加载中…"}</small>;
  const { context, wait } = workflow;
  const conflict = draft && JSON.stringify(context) !== JSON.stringify(draft);
  const handoff = workflowHandoff(task, context, language, includeReferences);
  const example = wait?.status === "waiting" && /^t_[a-z0-9]+$/.test(task.id) ? workflowExample(task.id, wait) : "";
  const linked = targets.filter(key => context[key]);
  return <>
    {offline && retry}
    {feedback && <div className="wf-feedback" role="status">{feedback}</div>}
    <section>
      <div className="wf-row">
        <h3>{en ? "Work context" : "工作上下文"}</h3>
        {!draft && <button type="button" onClick={() => { setFeedback(""); setDraft(context); }}>
          {Object.keys(context).length ? (en ? "Edit" : "编辑") : (en ? "Add context" : "添加上下文")}
        </button>}
      </div>
      {draft ? <form onSubmit={submit} autoComplete="off">
        <fieldset disabled={busy}>
          <small>{en ? "Absolute local paths or HTTPS links. No passwords or access tokens." : "使用本机绝对路径或 HTTPS 链接，不要填写密码或令牌。"}</small>
          {([...targets.slice(0, 4), "line", ...targets.slice(4)] as const).map(key =>
            <label key={key}>{workflowFields[key][index]}
              <input name={key} defaultValue={draft[key]} type={key === "line" ? "number" : "text"} min={1} max={2147483647}
                maxLength={key === "branch" ? 255 : 4096} spellCheck={false}
                placeholder={key.endsWith("Url") ? "https://…" : key === "repository" ? (en ? "Folder or HTTPS" : "目录或 HTTPS") : undefined} />
            </label>)}
          {notes.map(key => <label key={key}>{workflowFields[key][index]}
            <textarea name={key} rows={2} maxLength={4000} defaultValue={draft[key]} />
          </label>)}
          {conflict && <small role="alert">{en ? "Context changed elsewhere. Copy your edits before cancelling." : "其他位置已修改上下文，请先复制草稿再取消。"}</small>}
          <div className="wf-row">
            <button type="button" onClick={() => { setDraft(undefined); setFeedback(""); }}>{en ? "Cancel" : "取消"}</button>
            <button className="wf-primary" disabled={!!conflict} type="submit">{en ? "Save context" : "保存上下文"}</button>
          </div>
        </fieldset>
      </form> : <>
        {!linked.length && <small>{en ? "Link a folder, repository, file or conversation." : "关联目录、仓库、代码位置或对话，方便下次接续。"}</small>}
        {linked.map(key => {
          const target = context[key]!;
          const action = key === "branch" || !native ? (en ? "Copy" : "复制") : key === "file" ? (en ? "Reveal & copy" : "定位并复制")
            : workflowUrl(target) ? (en ? "Browser ↗" : "浏览器 ↗") : (en ? "Show" : "显示");
          return <div className="wf-row wf-item" key={key}>
            <div><small>{workflowFields[key][index]}</small><bdi>{key === "file" ? workflowLocation(context) : target}</bdi></div>
            <button type="button" onClick={() => void restore(key, target)}>{action}</button>
          </div>;
        })}
        {context.nextStep && <div className="wf-next">{workflowFields.nextStep[index]} · {context.nextStep}</div>}
      </>}
    </section>
    {!draft && <section>
      <div className="wf-row"><h3>{en ? "AI handoff" : "AI 工作交接"}</h3>
        <button type="button" onClick={() => void copy(handoff)}>{en ? "Copy Markdown" : "复制 Markdown"}</button>
      </div>
      <label className="wf-check"><input type="checkbox" checked={includeReferences} onChange={event => setIncludeReferences(event.target.checked)} />
        {en ? "Include paths, branch and links" : "包含路径、分支和链接"}
      </label>
      <details><summary>{en ? "Preview before sharing" : "分享前预览"}</summary><pre>{handoff}</pre></details>
    </section>}
    {task.status === "todo" && <section>
      <h3>{en ? "One-time event reminder" : "一次性事件提醒"}</h3>
      {wait && <div className="wf-row">
        <div><strong>{workflowKinds[wait.kind][index]}</strong> · {statuses[wait.status][index]}
          {wait.receivedAt && <small>{new Date(wait.receivedAt).toLocaleString(language)}</small>}
        </div>
        <button type="button" disabled={busy} onClick={() => void save({ wait: null })}>
          {wait.status === "waiting" ? (en ? "Cancel" : "取消等待") : (en ? "Clear" : "清除")}
        </button>
      </div>}
      {wait?.status !== "waiting" && <div className="wf-row">
        <select aria-label={en ? "Wait for" : "等待事件"} value={kind} onChange={event => setKind(WorkflowEventKind.parse(event.target.value))}>
          {WorkflowEventKind.options.map(value => <option key={value} value={value}>{workflowKinds[value][index]}</option>)}
        </select>
        <button type="button" className="wf-primary" disabled={busy} onClick={() => void save({ wait: kind })}>{en ? "Set wait" : "开始等待"}</button>
      </div>}
      <small>{en ? "Your local tool must report the event. No polling. Quiet hours and focus record it silently." : "需要本机工具回调，不自动查询外部服务。勿扰、专注时只记录。"}</small>
      {example && <details>
        <summary>{en ? "Local callback · Node.js 24+" : "本机回调 · Node.js 24+"}</summary>
        <small>{en ? "Run once when ready. The command reads the local connection file, not your clipboard." : "事件发生后执行一次。命令从本机连接文件读取令牌。"}</small>
        <pre>{example}</pre>
        <button type="button" onClick={() => void copy(example)}>{en ? "Copy callback command" : "复制回调命令"}</button>
      </details>}
    </section>}
  </>;
}
