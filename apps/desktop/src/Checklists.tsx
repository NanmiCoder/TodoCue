import { useEffect, useRef, useState } from "react";
import {
  MAX_CHECKLIST_ITEMS, MAX_CHECKLIST_TEMPLATES, MAX_SUBTASKS,
  type ApplyChecklist, type ChangeChecklist, type ChangeChecklistTemplate, type ChecklistSnapshot, type ChecklistTemplates, type Task,
} from "@todocue/shared";
import { checklistApplication, checklistPresets, copyChecklist, editChecklist, previewChecklist, type ChecklistEditor } from "./checklistDraft.js";
import { describeError, errorCode, isInvalidState, isNotFound, isVersionConflict } from "./errors.js";
import { Icon } from "./icons.js";
import { isCompositionKey } from "./quickAdd.js";
import { workspaceRequest, type WorkspaceProps } from "./workspace.js";
import "./checklists.css";

const templatesPath = "/checklists/templates";
const listPath = (id: string) => `/tasks/${encodeURIComponent(id)}/checklist`;
const versions = (list: ChecklistSnapshot) => ({ expectedVersion: list.version, expectedTaskVersion: list.task.version });
type Edit<Action = ChangeChecklist> = Action extends ChangeChecklist
  ? Omit<Action, "expectedVersion" | "expectedTaskVersion"> : never;

function TaskList({ list, en, busy, change, openTask, copy }: {
  list: ChecklistSnapshot;
  en: boolean;
  busy: boolean;
  change: (input: Edit) => Promise<boolean>;
  openTask: (task: Task) => void;
  copy: () => void;
}) {
  const [title, setTitle] = useState("");
  const [child, setChild] = useState(false);
  const [editing, setEditing] = useState<{ id: string; title: string }>();
  const { done, total } = list.progress;
  const locked = busy || list.task.status !== "todo";
  const detach = en ? "Detach without deleting task" : "解除关联，保留任务";
  const count = list.subtasks.length + list.unavailableSubtaskIds.length;
  const full = !editing && (child ? count >= MAX_SUBTASKS : list.items.length >= MAX_CHECKLIST_ITEMS);
  const stale = editing && list.items.find(item => item.id === editing.id)?.title !== editing.title;
  const submit = async () => {
    if (locked || full || stale || !title.trim()) return;
    const success = await change(editing ? { action: "rename", id: editing.id, title }
      : { action: child ? "addSubtask" : "add", title });
    if (success) { setTitle(""); setEditing(undefined); }
  };
  return (
    <section className="surface-card checklist-section">
      <div className="checklist-line">
        <strong className="checklist-name">{list.task.title}</strong>
        <button className="icon-button" aria-label={en ? "Open parent task" : "打开父任务"} onClick={() => openTask(list.task)}><Icon name="open" /></button>
      </div>
      <div className="checklist-line">
        <progress value={done} max={total || 1} aria-label={en ? "Checklist progress" : "清单进度"} />
        <span>{done} / {total}</span>
      </div>
      {list.task.status !== "todo" && <p>{en ? "Reopen the task to edit its checklist." : "重新打开任务后可编辑清单。"}</p>}
      <h3>{en ? "Checklist" : "检查清单"} · {list.items.length}</h3>
      {list.items.map(item => (
        <div className="checklist-line" key={item.id}>
          <label className="checklist-name">
            <input type="checkbox" checked={item.checked} disabled={locked}
              onChange={event => void change({ action: "check", id: item.id, checked: event.target.checked })} />
            <span className={item.checked ? "is-checked" : ""}>{item.title}</span>
          </label>
          <button className="icon-button" disabled={locked} aria-label={`${en ? "Rename" : "重命名"} ${item.title}`}
            onClick={() => { setEditing(item); setTitle(item.title); }}><Icon name="edit" /></button>
          <button className="icon-button" disabled={locked} aria-label={`${en ? "Remove" : "移除"} ${item.title}`}
            onClick={() => void change({ action: "remove", id: item.id })}><Icon name="close" /></button>
        </div>
      ))}
      <h3>{en ? "Subtasks" : "子任务"} · {count}</h3>
      {list.subtasks.map(task => (
        <div className="checklist-line" key={task.id}>
          <input type="checkbox" aria-label={task.title} checked={task.status === "done"}
            disabled={locked || (task.status !== "todo" && task.status !== "done")}
            onChange={event => void change({ action: "checkSubtask", id: task.id, checked: event.target.checked, expectedChildVersion: task.version })} />
          <button className="checklist-name" onClick={() => openTask(task)}>
            <span className={task.status === "done" ? "is-checked" : ""}>{task.title}</span>
            {task.status === "cancelled" && (en ? "(Cancelled)" : "（已取消）")}
            {task.status === "skipped" && (en ? "(Skipped)" : "（已跳过）")}
            <Icon name="open" size={13} />
          </button>
          <button className="icon-button" disabled={locked} title={detach} aria-label={`${detach}: ${task.title}`}
            onClick={() => void change({ action: "detach", id: task.id })}><Icon name="close" /></button>
        </div>
      ))}
      {list.unavailableSubtaskIds.map(id => (
        <div className="checklist-line" key={id}>
          <p className="checklist-name">{en ? "Deleted subtask · excluded from progress" : "子任务已删除，不计入进度"}</p>
          <button disabled={locked} onClick={() => void change({ action: "detach", id })}>{en ? "Detach" : "解除关联"}</button>
        </div>
      ))}
      {list.task.status === "todo" && (
        <form className="checklist-line" onSubmit={event => { event.preventDefault(); void submit(); }}>
          {editing ? <button type="button" disabled={busy} onClick={() => { setEditing(undefined); setTitle(""); }}>{en ? "Cancel" : "取消"}</button>
            : <select disabled={busy} aria-label={en ? "Add type" : "添加类型"} value={child ? "child" : "item"} onChange={event => setChild(event.target.value === "child")}>
              <option value="item">{en ? "Item" : "检查项"}</option>
              <option value="child">{en ? "Subtask" : "子任务"}</option>
            </select>}
          <input type="text" disabled={busy} maxLength={500} value={title} onChange={event => setTitle(event.target.value)}
            aria-label={en ? "Entry title" : "条目标题"} placeholder={editing ? (en ? "Rename item" : "修改检查项") : en ? "New entry" : "添加条目"}
            onKeyDown={event => { if (event.key === "Enter" && isCompositionKey(event.nativeEvent)) event.preventDefault(); }} />
          <button className="icon-button" type="submit" disabled={busy || full || stale || !title.trim()}
            aria-label={editing ? (en ? "Save name" : "保存名称") : en ? "Add" : "添加"}><Icon name={editing ? "check" : "plus"} /></button>
        </form>
      )}
      {stale && <p role="alert">{en ? "Item changed. Select it again to rename." : "条目已变更，请重新选择后修改。"}</p>}
      {full && <p role="alert">{en ? "Limit reached for this entry type." : "此类型条目已达上限。"}</p>}
      <button className="pill secondary" disabled={busy || !total} onClick={copy}>{en ? "Copy to template editor" : "复制到模板编辑区"}</button>
    </section>
  );
}

export function Checklists(props: WorkspaceProps) {
  return <ChecklistPanel key={props.task?.id ?? ""} {...props} />;
}

function ChecklistPanel({ language, board, task, refresh, openTask }: WorkspaceProps) {
  const en = language === "en";
  const presets = checklistPresets(en);
  const [selected, setSelected] = useState(task);
  const [snapshot, setSnapshot] = useState<ChecklistSnapshot>();
  const [catalog, setCatalog] = useState<ChecklistTemplates>();
  const [source, setSource] = useState({ id: "preset-0", version: 0 });
  const [editor, setEditor] = useState<ChecklistEditor>(() => editChecklist(presets[0]!));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const pendingApply = useRef<ApplyChecklist | undefined>(undefined);
  const list = snapshot?.task.id === selected?.id ? snapshot : undefined;
  const tasks = board.all.filter(candidate => candidate.status === "todo");
  if (selected && !tasks.some(candidate => candidate.id === selected.id)) tasks.unshift(list?.task ?? selected);
  const custom = source.id !== "draft" && !source.id.startsWith("preset-");
  const stale = custom && source.version !== catalog?.version;
  const { draft, valid, tooMany } = previewChecklist(editor, list);

  useEffect(() => {
    if (busy) return;
    let current = true;
    setLoadError("");
    const failed = (reason: unknown) => {
      if (current && !writing.current) setLoadError(describeError(reason, language));
    };
    void workspaceRequest<ChecklistTemplates>("GET", templatesPath).then(result => {
      if (current && !writing.current) setCatalog(result);
    }, failed);
    if (selected) void workspaceRequest<ChecklistSnapshot>("GET", listPath(selected.id)).then(result => {
      if (current && !writing.current) setSnapshot(result);
    }, reason => {
      if (current && !writing.current && isNotFound(reason)) setSnapshot(undefined);
      failed(reason);
    });
    return () => { current = false; };
  }, [selected?.id, board, busy, retry, language]);

  async function write(operation: () => Promise<void>) {
    if (writing.current) return false;
    writing.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    setConfirmDelete(false);
    try {
      await operation();
      refresh();
      return true;
    } catch (reason) {
      setError(isVersionConflict(reason) ? (en ? "Changed elsewhere. Review the refreshed list before retrying." : "内容已在别处修改，请核对刷新后的清单再重试。") : describeError(reason, language));
      if (isVersionConflict(reason) || isNotFound(reason) || isInvalidState(reason)) refresh();
      return false;
    } finally {
      writing.current = false;
      setBusy(false);
      setRetry(value => value + 1);
    }
  }

  function choose(id: string, content: ChecklistEditor) {
    setSource({ id, version: catalog?.version ?? 0 });
    setEditor(content);
    setConfirmDelete(false);
    setMessage("");
    setError("");
  }

  function save(input: ChangeChecklistTemplate) {
    void write(async () => {
      const updated = await workspaceRequest<ChecklistTemplates>("PATCH", templatesPath, input);
      setCatalog(updated);
      setSource({ id: input.action === "delete" ? "draft" : input.id ?? updated.templates.at(-1)!.id, version: updated.version });
      setMessage(input.action === "delete" ? (en ? "Template deleted. Draft kept." : "模板已删除，草稿已保留。") : en ? "Template saved." : "模板已保存。");
    });
  }

  function apply() {
    if (!valid || tooMany || (selected && list?.task.status !== "todo")) return;
    void write(async () => {
      const payload = checklistApplication(draft, list, pendingApply.current);
      pendingApply.current = payload;
      try {
        const result = await workspaceRequest<ChecklistSnapshot>("POST", "/checklists/apply", payload);
        pendingApply.current = undefined;
        setSnapshot(result);
        setSelected(result.task);
        setMessage(list ? (en ? "Added to checklist." : "已追加到清单。") : en ? "Task created." : "任务已创建。");
      } catch (reason) {
        if (errorCode(reason) !== "UNAVAILABLE") pendingApply.current = undefined;
        throw reason;
      }
    });
  }

  return (
    <div className="checklists">
      <label className="checklist-field">{en ? "Parent task" : "父任务"}
        <select disabled={busy} value={selected?.id ?? ""} onChange={event => {
          setSelected(tasks.find(candidate => candidate.id === event.target.value));
          setSnapshot(undefined);
          setError("");
          setMessage("");
        }}>
          <option value="">{en ? "Create a new task" : "创建新任务"}</option>
          {tasks.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
        </select>
      </label>
      {loadError && <div role="alert" className="checklist-line"><span className="checklist-name">{loadError}</span>
        <button className="pill secondary" disabled={busy} onClick={() => setRetry(value => value + 1)}>{en ? "Retry" : "重试"}</button></div>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {selected && !list && !loadError && <p role="status">{en ? "Loading checklist…" : "加载清单中…"}</p>}
      {list && <TaskList key={list.task.id} list={list} en={en} busy={busy} openTask={openTask}
        copy={() => choose("draft", copyChecklist(list))} change={input => write(async () => {
          setSnapshot(await workspaceRequest<ChecklistSnapshot>("PATCH", listPath(list.task.id), { ...input, ...versions(list) }));
        })} />}
      <section className="surface-card checklist-section">
        <h3>{en ? "Template preview" : "模板预览"}</h3>
        <div className="checklist-actions">
          {presets.map((preset, index) => <button className="pill secondary" key={index} disabled={busy}
            aria-pressed={source.id === `preset-${index}`} onClick={() => choose(`preset-${index}`, editChecklist(preset))}>{preset.title}</button>)}
          <button className="pill secondary" disabled={busy} aria-pressed={source.id === "draft"}
            onClick={() => choose("draft", { title: "", items: "", subtasks: "" })}>{en ? "Blank" : "空白"}</button>
        </div>
        {!!catalog?.templates.length && <select aria-label={en ? "Saved templates" : "自定义模板"} disabled={busy} value={custom && !stale ? source.id : ""}
          onChange={event => {
            const template = catalog.templates.find(entry => entry.id === event.target.value);
            if (template) choose(template.id, editChecklist(template));
          }}>
          <option value="" disabled>{en ? "Saved templates" : "自定义模板"}</option>
          {catalog.templates.map(entry => <option value={entry.id} key={entry.id}>{entry.title}</option>)}
        </select>}
        {stale && <p role="alert">{en ? "Templates changed. Reselect to edit or save this draft as a copy." : "模板库已变更，请重新选择后编辑，或将当前草稿另存为副本。"}</p>}
        <label className="checklist-field">{en ? "Template / new task title" : "模板或新任务名称"}
          <input type="text" maxLength={500} disabled={busy} value={editor.title} onChange={event => setEditor({ ...editor, title: event.target.value })} />
        </label>
        <p>{en ? "One entry per line. Subtasks are separate tasks." : "每行一项。子任务会作为独立任务创建。"}</p>
        {(["items", "subtasks"] as const).map(field => <label className="checklist-field" key={field}>
          {field === "items" ? (en ? "Checklist items" : "检查项") : en ? "Subtasks" : "子任务"} · {draft[field].length}
          <textarea rows={field === "items" ? 4 : 2} disabled={busy} value={editor[field]} onChange={event => setEditor({ ...editor, [field]: event.target.value })} />
        </label>)}
        {!valid && <p>{en ? "Enter a title and at least one entry, up to 500 characters each." : "填写标题及至少一项内容，每项最多 500 字。"}</p>}
        {tooMany && <p role="alert">{en ? `Limit per task: ${MAX_CHECKLIST_ITEMS} items and ${MAX_SUBTASKS} subtasks.` : `每个任务最多 ${MAX_CHECKLIST_ITEMS} 个检查项和 ${MAX_SUBTASKS} 个子任务。`}</p>}
        <div className="checklist-actions">
          <button className="pill" disabled={busy || !valid || tooMany || (!!selected && list?.task.status !== "todo")} onClick={apply}>
            {selected ? (en ? "Append to task" : "追加到所选任务") : en ? "Create task" : "创建任务"}
          </button>
          <button className="pill secondary" disabled={busy || !valid || !catalog || catalog.templates.length >= MAX_CHECKLIST_TEMPLATES}
            onClick={() => catalog && save({ action: "save", expectedVersion: catalog.version, template: draft })}>
            {custom ? (en ? "Save copy" : "另存副本") : en ? "Save template" : "保存模板"}
          </button>
          {custom && !stale && <>
            <button className="pill secondary" disabled={busy || !valid} onClick={() => save({ action: "save", expectedVersion: source.version, id: source.id, template: draft })}>{en ? "Update" : "更新模板"}</button>
            <button className="pill secondary" disabled={busy} onClick={() => confirmDelete ? save({ action: "delete", expectedVersion: source.version, id: source.id }) : setConfirmDelete(true)}>
              {confirmDelete ? (en ? "Confirm delete" : "确认删除") : en ? "Delete" : "删除模板"}
            </button>
            {confirmDelete && <button disabled={busy} onClick={() => setConfirmDelete(false)}>{en ? "Cancel" : "取消"}</button>}
          </>}
        </div>
        {catalog && catalog.templates.length >= MAX_CHECKLIST_TEMPLATES && <p>{en ? "Template library full. Update or delete a saved template." : "模板库已满，请更新或删除已有模板。"}</p>}
      </section>
    </div>
  );
}
