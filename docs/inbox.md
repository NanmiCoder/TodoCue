# Reminder center, bulk edits and Inbox

**Inbox / 暂存箱** holds open tasks without a plan, deadline or reminder. Capture a title here to create an ordinary task in All (`POST /v1/tasks` with `{ "title": "Sketch a mural" }`). Giving it a date takes it out of Inbox, not out of All. **Unscheduled / 未排期** means no plan; it includes Inbox tasks as well as tasks with deadlines or reminders. Removing a plan keeps deadlines and reminders. Moving to Inbox clears all three after confirmation. Neither action deletes a task or moves it to Trash.

**Reminder center / 未处理提醒** shows one current reminder per open task, not the delivery history. A submitted notification does not mean the task is complete. Select tasks to complete, snooze from now, or change plans. In the bulk editor, select tasks to change their plan, project or priority. The rescheduling preview applies the chosen policy (plan only, include reminder, or include reminder and deadline) separately in each task’s time zone.

Single-task rescheduling and undo use the same version-checked task commands as the detail view. Multiple selections use one atomic batch: a conflict leaves every selected task unchanged.

选择范围仅限当前页，每页最多 200 项。更换筛选、搜索、翻页或手动刷新都会清空选择。若任务或提醒已变化，请刷新后重新选择。单项改期与详情页共用改期和撤销命令；多选改期整批生效或整批取消。页面可撤销最近一次成功的改期或批量操作，不会覆盖后续编辑，也不会重新发送已过期的提醒。暂存和未排期都不是删除。

## Local API

Use the [local connection and Bearer token](api.md#connection). Send JSON for writes.

- `GET /v1/inbox` returns `{ reminders }` ordered by reminder time. Each reminder has a `kind`: `missed`, `submitted`, `failed`, `retrying`, `snoozed` or `pending`. Ordinary future notifications, cancelled reminders, old fire times and closed tasks are excluded. Explicit snoozes are visible before their new fire time. Join `taskId` to `GET /v1/board` for titles and current task versions.
- `POST /v1/inbox/batch` accepts `action` and 1–200 unique `items` with `id` and `expectedVersion`. Use `complete` to finish tasks, `snooze` to move reminders, or `update` with a nonempty `patch` on each item. For `snooze`, supply exactly one top-level field: `minutes` (integer 1–43200, relative to the server clock) or `until` (a future ISO 8601 instant with `Z` or a numeric offset). All selected reminders move to the same instant. Allowed patch keys: `project`, `priority`, `scheduledDate`, `scheduledAt`, `dueDate`, `dueAt`, `reminderAt`. Omit unchanged fields, use `null` to clear nullable fields and `none` to remove priority. New reminder times must be in the future. The response is `{ count, undoToken }`.
- `POST /v1/inbox/undo` takes `{ token }` using the last successful batch’s `undoToken` for this database, and returns `{ count, expiredReminders }`. The token is single-use. Undo reopens completed tasks or reverses only the changed fields. It skips expired reminders without a handled delivery record, and restores previously handled reminders as history without sending them again.

Both writes are atomic. An invalid patch (`400`), missing task (`404`), stale version, closed target, superseded undo token or no applicable changes (`409`) leaves the batch unapplied. Refresh the board and reminder list before retrying a conflict. Use an `Idempotency-Key` for retries after a lost response.

Example update body:

```json
{
  "action": "update",
  "items": [
    { "id": "task-a", "expectedVersion": 3, "patch": { "project": "Studio", "priority": "high" } },
    { "id": "task-b", "expectedVersion": 7, "patch": { "scheduledDate": null, "scheduledAt": null } }
  ]
}
```
