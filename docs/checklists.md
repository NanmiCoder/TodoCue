# Checklists, subtasks and templates

Use the desktop checklist panel to preview Workday, Meeting prep, Weekly report or Release in English or Chinese. Edit the title and enter one checklist item or subtask per line. Blank lines are ignored. A preview does not create tasks. Save a copy to reuse the draft, update a saved template, or confirm deletion to remove it from the library. A saved template is independent of every list created from it.

Choose a parent to append entries without changing its existing title, notes, schedule or checks. Choosing **Create a new task** instead creates a parent named after the draft. A checklist item is a local tick box. A subtask is a regular task with its own lifecycle; it inherits the project and time zone, not deadlines or reminders. Detaching it only removes the relationship. Completing all entries does not close the parent, and a closed parent must be reopened before editing its list.

Progress counts checked items and completed subtasks out of all items and all open or completed subtasks. Cancelled, skipped and deleted children do not count. Restoring a deleted task restores its link unless detached. Copying a list into the template editor keeps titles only and skips inactive and missing children.

## Local API

Use the normal bearer token. Titles are trimmed, single-line strings of 1–500 characters. A draft is `{ "title": "Release", "items": ["Check tests"], "subtasks": ["Publish"] }`; both arrays are required, with at least one entry between them. Each list or template allows 100 items and 50 child references (including inactive and missing references). The local library holds 50 templates.

- `GET /v1/checklists/templates` returns `{ version, templates }` with a UUID `id` on each saved draft. Built-ins are local to the desktop and do not occupy slots.
- `PATCH /v1/checklists/templates` accepts `{ action: "save", expectedVersion, template }` to create, the same body with `id` to update, or `{ action: "delete", expectedVersion, id }` to delete. Returns the updated library. Do not include `id` inside the draft.
- `POST /v1/checklists/apply` accepts `{ template, requestId?, target? }`. Omit `target` to create a parent, or set it to `{ taskId, expectedVersion, expectedTaskVersion }` to append. Pass a fresh UUID `requestId` for each intended application and reuse it with an identical payload on uncertain retries. During idempotency retention, a replay returns the current snapshot of the same task; different input with the same UUID returns `422 IDEMPOTENCY_MISMATCH`.
- `GET /v1/tasks/:id/checklist` returns `{ task, version, items, subtasks, unavailableSubtaskIds, progress: { done, total } }`. Items have `{ id, title, checked }`; subtasks are regular task objects. The initial list version is zero.
- `PATCH /v1/tasks/:id/checklist` requires `expectedVersion` from the checklist and `expectedTaskVersion` from its parent. Send `action` and the fields in the table. Both PATCH and apply return a checklist snapshot.

| Action | Additional fields |
| --- | --- |
| `add`, `addSubtask` | `title` |
| `rename` | item `id`, `title` |
| `check` | item `id`, `checked` (boolean) |
| `remove` | item `id` |
| `checkSubtask` | child `id`, `checked` (boolean), `expectedChildVersion` from the child task |
| `detach` | child `id` |

The catalog and task checklists use separate versioned records in SQLite settings. Checklist writes do not bump the parent task version. Each mutation is transactional, including child creation and status changes. A stale version returns `409 VERSION_CONFLICT`; reload and review the new state before resubmitting. Other errors include invalid input (`400`), missing task or entry (`404`), closed task (`409 INVALID_STATE`), and unreadable stored data (`500`, no overwrite).
