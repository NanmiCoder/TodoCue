# TodoCue Local API (v1)

Single-user local HTTP API served by the TodoCue runtime on `127.0.0.1`.
CLI, MCP, the native macOS client and the shared desktop preview are thin clients of this API. `packages/client` provides a browser-compatible typed client; the desktop host proxies authentication and SSE.

## Connection

- Runtime writes `~/.todocue/connection.json` (mode 0600, honours `TODOCUE_HOME`):
  ```json
  { "baseUrl": "http://127.0.0.1:47831", "token": "<random>", "pid": 123, "startedAt": "…Z", "runtimeVersion": "0.1.1" }
  ```
- Every request except `GET /v1/health` needs `Authorization: Bearer <token>`.
- Default port `47831` (`TODOCUE_PORT` overrides). All routes are under `/v1`.
- In managed Windows builds the Rust host keeps the loopback port while the Node worker sleeps. `windowsSleeping: true` in the connection file is not an outage. The next business request wakes the worker; allow for startup latency. A desktop event subscription reconnects on worker generation changes. Avoid periodic health probes if you want idle sleep.
- JSON bodies; `Content-Type: application/json`.
- Errors: `{ "error": { "code": "...", "message": "...", "details"?: … } }` with codes
  `VALIDATION_ERROR`(400) `UNAUTHORIZED`(401) `NOT_FOUND`(404) `VERSION_CONFLICT`(409)
  `INVALID_STATE`(409) `IDEMPOTENCY_MISMATCH`(422) `UNAVAILABLE`(503) `INTERNAL`(500).
- Writes may send `Idempotency-Key: <string>`; a replay with the same key + same body returns the
  original response, a different body returns `IDEMPOTENCY_MISMATCH`.
- Writes may send `X-TodoCue-Origin: cli` or `X-TodoCue-Origin: mcp:<client name>` (letters, digits,
  space, `.`, `(`, `)`, `-`, `_`; at most 60 after `mcp:`). The CLI and MCP server send it. A task created
  with it carries `origin`, and each successful write is recorded for `GET /v1/activity`. Other values
  are ignored; the desktop app sends none.
- Optimistic concurrency: mutating task/series calls accept `expectedVersion`; a stale value returns
  `VERSION_CONFLICT` with `{ id, expectedVersion, currentVersion }`.

## Time model

- Instants are stored/returned as ISO-8601 UTC (`2026-09-07T01:30:00.000Z`).
- Inputs accept ISO with offset/`Z`, or a local ISO date-time without offset which is interpreted in
  the request `timezone` (default: runtime timezone).
- Date-level fields are `YYYY-MM-DD` local dates. `scheduledDate` xor `scheduledAt`; `dueDate` xor `dueAt`.
- `reminderAt` is always an instant. Every task has exactly one optional reminder.

## Task object

```json
{
  "id": "t_…", "title": "…", "notes": null, "project": null, "priority": "none|low|medium|high",
  "estimateMinutes": null,
  "scheduledDate": "2026-09-07" , "scheduledAt": null,
  "dueDate": null, "dueAt": null, "reminderAt": null,
  "timezone": "Asia/Shanghai",
  "status": "todo|done|cancelled|skipped", "completedAt": null,
  "seriesId": null, "occurrenceDate": null,
  "attachments": [],
  "origin": "mcp:claude-code",
  "version": 1, "createdAt": "…Z", "updatedAt": "…Z"
}
```

`origin` is present only on tasks created through the CLI (`cli`) or an MCP client (`mcp:<name>`); it moves
to and from the Trash with the task. For a series only the first instance carries it.

`GET /v1/activity?limit=200` returns `{ entries: [{ id, at, origin, action, taskId, title }] }`, newest
first (limit 1–1000). `action` is `create`, `create_series`, `update`, `delete`, `complete`, `reopen`,
`cancel`, `skip`, `snooze`, `stop_series`, `periodic` or `checklist`. Replayed idempotent requests are not
recorded again. Entries older than 30 days are dropped; backups do not include them.

`GET /v1/agent-review` and `PUT /v1/agent-review` (`{ enabled: boolean }`) read and set whether tasks created by an
MCP client wait for the person. While on, such a task is left out of `/v1/board`'s `today`, `next`, `all` and
`upcoming` and listed in `board.review` instead; `POST /v1/tasks/:id/accept` keeps it (it then joins the lists),
and an ordinary `DELETE` discards it. Its reminder is delivered as usual. CLI-created tasks never wait.

## Endpoints

| Method | Path | Body / Query | Returns |
|---|---|---|---|
| GET | `/v1/health` | – | `{ ok, runtimeVersion, pid }` (no auth) |
| GET | `/v1/context` | – | `{ now, timezone, today, localNow, weekday, runtimeVersion }` |
| GET | `/v1/tasks` | `status` (repeatable), `project`, `seriesId`, `q`, `from`, `to`, `includeUnscheduled`, `limit` | `{ tasks: Task[] }` (runtime order: overdue → due → scheduled → unscheduled, then priority, due, plan day and time) |
| POST | `/v1/tasks` | CreateTaskInput (see below) | `201 { task, series? }` |
| GET | `/v1/tasks/:id` | – | `{ task, series?, reminder? }` |
| PATCH | `/v1/tasks/:id` | UpdateTaskInput (`expectedVersion?`, partial update, `null` clears nullable fields) | `{ task }` |
| GET | `/v1/tasks/:id/attachments` | – | `{ attachments: Attachment[] }` |
| POST | `/v1/tasks/:id/attachments` | `{ files: AttachmentUpload[], expectedVersion? }` | `201 { task }` |
| GET | `/v1/tasks/:id/attachments/:attachmentId` | – | `{ attachment, dataBase64 }` |
| GET | `/v1/tasks/:id/attachments/:attachmentId/content` | – | Binary file, authenticated, `no-store`, download disposition |
| DELETE | `/v1/tasks/:id/attachments/:attachmentId` | `{ expectedVersion? }` | `{ task }` |
| DELETE | `/v1/tasks/:id` | `{ expectedVersion? }` | `{ deleted: true, task }` — moves the task to Trash, removing it from active queries and delivery. `task` is its last state. A repeat call is `NOT_FOUND`. Use the trash endpoints to restore or purge. |
| POST | `/v1/tasks/:id/complete` | `{ expectedVersion? }` | `{ task }` |
| POST | `/v1/tasks/:id/reopen` | `{ expectedVersion? }` | `{ task }` (undo; past reminders are not re-sent) |
| POST | `/v1/tasks/:id/cancel` | `{ expectedVersion? }` | `{ task }` (keeps the task in history and reopenable; use `DELETE` to move it to Trash) |
| POST | `/v1/tasks/:id/skip` | `{ expectedVersion? }` | `{ task }` (series instances only) |
| POST | `/v1/tasks/:id/snooze` | `{ expectedVersion?, minutes?, until? }` — `minutes` is an integer from 1 to 43200 (default 10); a future `until` instant takes precedence. | `{ task }` (only moves the reminder) |
| GET | `/v1/today` | – | TodayResult |
| GET | `/v1/next` | – | NextResult |
| POST | `/v1/series` | CreateSeriesInput | `201 { series, tasks }` |
| GET | `/v1/series` | `status?` | `{ series: Series[] }` |
| GET | `/v1/series/:id` | – | `{ series, tasks }` |
| POST | `/v1/series/:id/stop` | `{ expectedVersion? }` | `{ series, cancelledTaskIds }` |
| GET | `/v1/reminders` | `status` (repeatable), `taskId`, `limit` | `{ reminders: Reminder[] }` |
| GET | `/v1/events` | SSE, optional `Last-Event-ID` | stream of RuntimeEvent |
| GET | `/v1/export` | – | ExportBundle |
| GET | `/v1/doctor` | – | DoctorReport |
| POST | `/v1/reminders/retry-failed` | – | `{ requeued }` — 把最近 24 小时内投递失败的提醒重新放回队列 |
| POST | `/v1/notifications/request-authorization` | – | `{ authorization, available, detail, needsSystemSettings, requeued }` |
| POST | `/v1/notifications/open-settings` | – | `{ ok, url }` |
| POST | `/v1/notifications/test` | `{ title?, body? }` | `{ ok, channel }` |

`request-authorization` 只在 macOS 尚未记录过决定时才会真正弹出系统授权窗。一旦用户做过选择（无论允许或
拒绝），`needsSystemSettings` 为 `true`，表示系统不会再询问，必须由用户到「系统设置 › 通知」里手动开启；
此时调用 `open-settings` 可直接打开该面板并定位到 TodoCueNotifier。`open-settings` 的 `ok` 为 `false`
表示打开失败（例如运行环境没有 GUI 会话），调用方应退回到显示手动操作路径的文案。
授权变为 `authorized`/`provisional` 时，`request-authorization` 会把最近 24 小时内失败的提醒重新入队，数量放在
`requeued`；`reminders/retry-failed` 做同样的事，供用户在修好通知设置后手动触发。

### Workspace, focus and reminders

The following authenticated routes use the same data directory as `/v1/board`. The paths in these tables include the `/v1` prefix. Send JSON bodies for mutations. Task versions, focus versions and backup revisions are independent.

| Method | Path | Request / result |
| --- | --- | --- |
| GET, PATCH | `/v1/reminder-policy` | Patch at least one of `privacy` (boolean), `meetingQuiet` (boolean, default on: on Windows, while a camera or microphone is in use, ordinary reminders are held a minute at a time and then delivered together; urgent ones are not held), `minutes` (30 or 60), `until` (ISO instant or `null` to end the current quiet period), `workdays` (`{start,end}` in `HH:mm` or `null`). Do not combine `minutes` and `until`. Returns `{policy,quietUntil,quietStartsAt,focusUntil,timezone}`. |
| GET | `/v1/desktop/state` | Returns `{privacy,quiet,focus,unhandled}`. Focus is null or `{title,remainingSeconds,autoPause,paused}`. A private title is blank. Quiet includes a running focus timer. Each entry in `unhandled` contains only `{id,taskId,fireAt}`. The array is empty while private or quiet. |
| GET | `/v1/focus` | `{active,last}`. Use the active session's `id` and `version` for commands. |
| POST | `/v1/focus/start` | `{minutes,taskId?,autoPause?,language?}`. Duration is 1–1440 minutes. Omit the task or set it to `null` for a free session. |
| POST | `/v1/focus/pause`, `/v1/focus/resume`, `/v1/focus/finish`, `/v1/focus/extend` | `{id,expectedVersion}`; extend also requires `minutes`. |
| POST | `/v1/focus/away` | `{seconds}` reports idle time; the host may report zero for a lock. Only applicable to auto-pause sessions. |
| GET, PUT | `/v1/focus/estimates` (GET), `/v1/focus/estimates/:id` (PUT) | Read the estimate/time log or set `{minutes}` (0–43200) on a task. PUT returns `{id,minutes}`. |
| GET, PATCH | `/v1/planner` | Settings: `enabled`, `time`, `workEnd` (`HH:mm`), `weekdays` (1 = Monday through 7 = Sunday). Returns `{settings,nextAt,privacy,deferrals}`; `nextAt` is UTC or null. |
| GET, POST | `/v1/inbox` (GET), `/v1/inbox/batch`, `/v1/inbox/undo` (POST) | [Reminder states and atomic batch edits](inbox.md). Bulk `snooze` requires either `minutes` (1–43200) or `until` (future instant with offset), never both. Batch returns `{count,undoToken}`; use `{token}` to undo the latest batch once. |
| GET, PATCH, POST | `/v1/checklists/templates`, `/v1/tasks/:id/checklist` (GET, PATCH), `/v1/checklists/apply` (POST) | [Templates, checkboxes and independent child tasks](checklists.md). |
| GET, PATCH, POST | `/v1/tasks/:id/workflow` (GET, PATCH), `/v1/tasks/:id/workflow/events` (POST) | [Context and one-shot events](workflow.md). Post `{waitId,kind}` for the current wait only. |

The Windows edge bar joins each `unhandled` reference with a current open task in `/v1/board` by task ID and reminder time. The array covers due reminders that emitted a cue, including retries, and submitted, missed or failed deliveries. It excludes cancelled rows and reminders still awaiting their first delivery in quiet hours. Urgent tasks come first, then the most recent reminder time. Fresh `reminder.fired` events can open the bar. Reading the snapshot alone only restores the indicator. Completing a task or snoozing it uses the existing task routes with `expectedVersion`. Quiet-period boundaries emit `reminder.updated` with ID `policy` even when nothing is due.

### Trash and local backups

| Method | Path | Request / result |
| --- | --- | --- |
| GET | `/v1/protection` | `{trash,backups,revision,available,autoError,focusActive}`. Refresh before a restore. |
| POST | `/v1/trash/:id/restore` | `{expectedVersion}` → `{task}`. |
| DELETE | `/v1/trash/:id` | `{expectedVersion,confirm:true}` → `{deleted:true,id}`. Permanent in the live database; existing backups are not erased. |
| POST | `/v1/backups` | `{}` → HTTP 201 `{backup}`. |
| POST | `/v1/backups/:id/restore` | `{revision,confirm:true}` → `{safety}`. Requires a current revision and a successful pre-restore safety backup. |

Tasks stay in Trash for 7 days. The runtime purges older ones permanently at startup and at each local day change (`task.deleted` is emitted for each), together with idempotency records older than 24 hours; existing backups are not erased. Use server-provided backup IDs, never arbitrary paths. Finish active focus and wait for in-flight scheduler delivery before restoring. Automatic snapshots are coalesced to at most one per 24 hours of changes; the most recent seven are kept. This limit does not delete manual or safety backups. Restore covers task data, attachments, ordering, series, reminders, periodic rules, trash, task checklists, recorded time, deferral counts and workflow context. It does not roll back templates, application preferences or separate home files, resume timers or replay expired reminders, old event waits or notification actions. Keep a separate copy of the full data directory before upgrading.

### 提醒投递语义

`medium` 任务符合时间条件时提前 10 分钟预告，`high` 任务提交后仍未处理时每 5 分钟最多追加两次提醒。其他优先级不追加。相同时刻到期的任务可合并。勿扰时段暂缓任务投递，恢复时汇总；专注期间紧急任务可通过，手动或工作日勿扰仍优先。隐私模式隐藏系统通知正文中的任务信息，并抑制会显示标题的提醒卡片；它不限制已认证客户端读取自己的任务数据。
预告、勿扰暂缓与紧急追加的进度存放在提醒行上（schema v8 起，`reminders` / `trash_reminders` 的 `previewed`、`deferred`、`follow_up_at`、`follow_up_round`、`follow_up_version` 列），重启后不会重复预告或多发追加；这些列不出现在 `Reminder` 响应里，从回收站恢复任务或从备份恢复时会重置为初始值。`overduePending` 不统计勿扰期间暂缓的提醒。

`status: "submitted"` 只表示通知已**提交给系统**，不保证用户看到（专注模式、通知样式为「无」等无法被检测到）。
投递失败时提醒保持 `pending` 并按退避重试：30 秒、2 分钟、5 分钟、之后每 15 分钟一次，直到提醒时间后满 24 小时
才变为 `failed`。恢复后迟到的提醒标题带「错过的提醒」，状态为 `missed`（超过 2 分钟）或 `submitted`。runtime
启动、检测到睡眠唤醒、授权恢复时，最近 24 小时内的 `failed` 提醒会再次入队。已经提交过的提醒，不会因为之后
编辑无关字段（标题、备注等）而重复发送；只有提醒时间本身改变才会生成新的提醒。

`GET /v1/doctor` 的 `notifier` 另含可选字段：`alertStyle`（macOS：`none|banner|alert`）、`visible`（授权了但系统不会
显示时为 `false`）、`degraded`（helper 缺失，走 osascript 降级通道）、`registered`（Windows：toast 的
AppUserModelID 已注册）。顶层的可选 `reminders` 给出 `failed`（只统计最近 24 小时内的失败，即重发还有意义的那些；更早的仍可用 `GET /v1/reminders?status=failed` 查看）、`retrying`、`overduePending`、`lastError`、
`lastTickAt`（上次完整调度的启动时间）。调度器在空闲时可长时间不访问数据库；仅当超过计划执行时间 60 秒仍未执行时，`checks` 里的 `reminderDelivery` 才会将调度停滞报为 `error`。

Windows 通知关闭时，`notifier.detail` 会区分 `DisabledForApplication`、`DisabledForUser`、`DisabledByGroupPolicy` 和 `DisabledByManifest`。前两项可以在系统设置里处理，后两项分别需要检查组织策略或安装。测试通知保留请求中明确提供的文字，默认文案按当前数据目录的语言偏好或系统 UI 语言选择。Windows 通知按数据目录和目标分组替换，任务、周期、汇总与测试的通知有效期分别为 4 小时、15 分钟、1 小时和 5 分钟；通知过期不修改任务状态。

### CreateTaskInput

```json
{
  "title": "写周报", "notes": "…", "project": "work", "priority": "high", "estimateMinutes": 30,
  "scheduledDate": "2026-09-08", "scheduledAt": null,
  "dueDate": null, "dueAt": "2026-09-08T18:00:00",
  "reminderAt": "2026-09-08T17:30:00", "timezone": "Asia/Shanghai"
}
```

Use `priority` values `none` (普通), `low` (低), `medium` (重要) or `high` (紧急).
Planning, deadlines and priority never implicitly set a reminder. Use `reminderAt` for one-off notifications.

For recurring work, send local occurrence times. The runtime creates a series and returns
`{ task: <first instance>, series }`. Use `{"kind":"daily"}` or the weekly rule below.
Deadlines are per instance. Any attachments supplied here belong to the first instance only.

```json
{
  "title": "评审", "priority": "high", "timezone": "Asia/Shanghai",
  "repeat": { "kind": "weekly", "weekdays": [1, 3, 5] },
  "scheduledTime": "09:00", "reminderTime": "08:50", "startDate": "2026-09-08", "endDate": null
}
```

### UpdateTaskInput

Omit fields to preserve them. To clear an estimate, send `"estimateMinutes": null` (`edit --clear-estimate`).
Zero is a valid estimate. Reset priority with `"priority": "none"`. Use `"reminderAt": null` to cancel a reminder.
Setting a date or instant replaces the other member of the corresponding plan or deadline pair.
To clear either pair, send both members as null. Pass `expectedVersion` from the task you read.

```json
{ "expectedVersion": 3, "priority": "medium", "estimateMinutes": null, "reminderAt": null }
```

CLI edits accept repeated `--remove-attachment ID` together with `--attach PATH` to remove and add files in a single versioned update.
[Task field reference](../skills/todocue/references/task-fields.md) maps the API to the CLI and MCP.

### TodayResult

```json
{
  "date": "2026-09-07", "timezone": "…", "now": "…Z", "remaining": 3,
  "items": [ { "task": Task, "reasons": ["overdue"|"due_today"|"scheduled_today"|"carried_over"], "section": "overdue|must|scheduled" } ],
  "completed": [ Task ]
}
```
`items` is ordered by the runtime (section order overdue → must → scheduled; then priority, due, plan — a day's plans as a timeline: by day, tasks with a `scheduledAt` first by time, then date-only ones — and created).
`completed` is tasks completed on the local date (by actual completion time).

### NextResult

```json
{ "now": "…Z", "timezone": "…", "next": { "task": Task, "group": "overdue|due_today|scheduled_reached|unscheduled", "reason": "…" } | null, "candidates": [ … ] }
```
Tasks whose scheduled time has not arrived are excluded.

### Series

```json
{ "id": "s_…", "title": "…", "notes": null, "project": null, "priority": "none", "estimateMinutes": null,
  "rule": { "kind": "daily" } | { "kind": "weekly", "weekdays": [1,2] },
  "scheduledTime": "09:00" | null, "reminderTime": "08:50" | null, "timezone": "…",
  "startDate": "…", "endDate": null, "status": "active|stopped", "stoppedAt": null,
  "generatedThrough": "…", "version": 1, "createdAt": "…Z", "updatedAt": "…Z" }
```
Instances are pre-generated 30 days ahead and topped up on start, day change and queries.
Editing/completing/skipping affects one instance. Stopping cancels instances after today and keeps history.
To change a rule: stop the series and create a new one.

### Reminder

```json
{ "id": "r_…", "taskId": "t_…", "fireAt": "…Z", "status": "pending|submitted|failed|missed|cancelled",
  "attempts": 0, "lastError": null, "submittedAt": null, "channel": "helper|osascript|summary:<channel>" | null,
  "createdAt": "…Z", "updatedAt": "…Z" }
```

### SSE `/v1/events`

```
id: 42
event: task.updated
data: {"seq":42,"type":"task.updated","at":"…Z","id":"t_…"}
```
Event types: `reminder.fired`, `task.created`, `task.updated`, `task.deleted` (`id` is the removed task;
`related.seriesId` when it was a series instance), `series.created`, `series.updated`, `reminder.updated`
(`related.taskId` for a task, or `id` = `policy` or `focus` for rescheduling), `focus.updated`, `day.changed`, `runtime.started`. A `: ping` comment is sent every 15s while subscribed to a running worker.
Clients subscribe first, then load snapshots; on reconnect they must re-sync (`/v1/today`, `/v1/tasks`).

## Notification click → app

The notification body opens the task or periodic rule in the appropriate data directory. Detail links do not change state. Windows Toast buttons can complete or snooze for 10 or 60 minutes without opening the panel. On cold and warm activation, the native host validates the directory and forwards only the opaque action ticket to `POST /v1/toast-actions`, using Bearer authentication and a JSON body containing only `{ticket}`. Do not send query parameters or an `Idempotency-Key`. This endpoint is not exposed through the WebView bridge.

Tickets are scoped to one data directory, target, reminder version or periodic occurrence/round, and expiration time. SQLite stores digests only. A successful action invalidates the entire group and returns `{ok:true,action,taskId?}` or `{ok:true,action,periodicId?}`. Actions are `complete`, `snooze10`, `snooze60`. Expired, stale or already consumed tickets return HTTP 409. Never log or replay a ticket.

## Attachments

Create tasks with `attachments: AttachmentUpload[]`. Patch with `addAttachments` and/or
`removeAttachmentIds`; omitted fields preserve existing attachments. Text edits, removals and uploads
commit in one transaction, increment the task version once and emit `task.updated`. Upload POST/PATCH
supports the usual `Idempotency-Key` and `expectedVersion` semantics.

```json
{
  "title": "整理灵感",
  "attachments": [
    { "name": "idea.png", "mediaType": "image/png", "dataBase64": "<standard padded base64>" },
    { "name": "notes.txt", "mediaType": "text/plain", "dataBase64": "<standard padded base64>" }
  ]
}
```

`mediaType` is optional: common filename extensions are inferred, otherwise `application/octet-stream`.
Filename must be a plain basename, up to 255 characters, without path separators/control characters.
Limits: 20 files per task, 10 MiB per file, 30 MiB total decoded bytes per task. Upload-capable routes
accept up to 42 MiB JSON; other routes retain their 1 MiB limit. Empty files are allowed.

Every task snapshot includes metadata only:

```json
{ "id": "a_…", "taskId": "t_…", "name": "idea.png", "mediaType": "image/png",
  "size": 1234, "sha256": "<64 hex chars>", "createdAt": "…Z" }
```

Bytes are copied into SQLite BLOBs with their metadata; deleting/moving the original file does not
break the attachment. Database backups include them. Schema v1 is backed up before migration to v2.
JSON exports retain `version: 1` and add an `attachments` array of metadata plus `dataBase64`, while
legacy tasks decode with empty attachments. There is no JSON import endpoint.

Attachments on recurring creation belong to the **first instance only**. Add files to later instances
explicitly; series generation never duplicates attachment bytes automatically.

## Reminder Cue events

When privacy is off, the scheduler emits `reminder.fired` for an eligible primary reminder or group, independently of system notification success. Early previews and follow-ups do not emit an extra Cue:

```json
{ "seq": 43, "type": "reminder.fired", "at": "…Z", "id": "r_…",
  "related": { "taskId": "t_…", "fireAt": "…Z", "count": "1", "late": "false" } }
```

Missed reminders may be grouped (`count > 1`, `late: "true"`); `id` and `taskId` identify the first
current reminder in the group. Notification retries do not emit another Cue. Snoozing creates a new
reminder and can produce a new Cue. The macOS client ignores stale/replayed events, cancelled/completed
or rescheduled tasks, disabled notch UI, and full screen when quiet mode is enabled. App must be running
on a Mac with a notch for a Cue to appear; the background system notification path remains independent.

## Periodic reminders

Interval reminders are independent of tasks/series: no task per trigger, no calendar projection and no Apple Calendar/Reminders synchronization. Create in **one call**:

```json
{ "title": "起来活动一下", "intervalMinutes": 30 }
```

Only those two fields are required. Defaults: `weekdays: [1,2,3,4,5,6,7]`, `windows: [{"start":"09:00","end":"18:00"}]`, `mode: "after_completion"`, `followUpMinutes: 10`, runtime IANA `timezone`, `enabled: true`. The UI uses the same defaults. (Before v0.9 the default mode was `fixed`; rules already saved keep the mode they were saved with, and rules saved before `followUpMinutes` existed read as 10.) `followUpMinutes` is an integer 0–120 and only matters for `after_completion`; `0` turns follow-ups off. Windows are shared across all selected weekdays. Intervals are integer minutes, 1–1440; windows cannot overlap or cross midnight; `24:00` is an end-only value. At least one window must be longer than the interval. Days/windows are normalized into ascending order.

| Method | Path | Input | Result |
|---|---|---|---|
| POST | `/v1/periodic-reminders/preview` | Create input | `{ config, summary, nextFireAt }`, no writes |
| POST | `/v1/periodic-reminders` | Create input; `Idempotency-Key` | `201 { reminder }` |
| GET | `/v1/periodic-reminders` | Optional `q` title filter | `{ reminders }` |
| GET | `/v1/periodic-reminders/:id` | — | `{ reminder }` |
| PATCH | `/v1/periodic-reminders/:id` | Provided config fields, `expectedVersion?` | `{ reminder }` |
| POST | `/v1/periodic-reminders/away` | `{ minutes }` (integer 3–1440) | `{ reset: [ruleId…] }` |
| POST | `/v1/periodic-reminders/:id/action` | `{ action, expectedVersion?, occurrenceId?, round?, minutes? }` | `{ reminder }` or `{ deleted: true, id }` |
| GET | `/v1/periodic-reminders/:id/occurrences` | — | `{ occurrences }`, most recent 200 |

Actions: `pause`, `resume` (also clears today's pause), `pause_today`, `complete`, `snooze` (default 10 minutes), `delete`. Use the current `occurrenceId` and `round` when completing/snoozing. The configuration version changes on edits/pause/resume; scheduled delivery and user completion do not increment it. Mutations accept the existing idempotency header; stale versions return `VERSION_CONFLICT`, stale instances/rounds `INVALID_STATE`. Field validation returns the existing structured error details.

A reminder includes normalized configuration, `id`, configuration `version`, state `revision`, `createdAt`, `updatedAt`, `pausedOn`, `stateDate`, `nextFireAt` (UTC or null), `currentOccurrenceId`, `currentOccurrence`, Chinese `summary` and `state` (`scheduled`, `waiting`, `paused_today`, `paused`). `revision` increases with every persisted rule or occurrence state change, including channel selection and receipts, even when the clock has not advanced. Clients reject older revisions within a configuration version and discard list requests overtaken by an authoritative mutation response. Older saved rules without this additive field read as revision 0. A current occurrence records `ruleVersion`, original `scheduledAt`, effective `fireAt`, delivery `round`, `followUps` (unanswered re-asks of this occurrence; reset by a snooze), `snoozes` (snoozes the user chose; never reset; `round` counts both),  `handledVia` (`"user"` or `"away"` on a completed occurrence; absent on older records), `delivery`, `channel`, `result`, timestamps and `lastError`. Delivery is separate from completion: `displayed` means the App acknowledged its card, `submitted` means submitted to the notification system; neither proves the user completed the action. A claim still in flight can transiently appear as `waiting`; UI completion is available once displayed/submitted.

`fixed` slots are anchored separately to each window: first at start + interval, ending strictly before the end. Completing does not shift the grid. `after_completion` waits for confirmation; completion re-arms from confirmation + interval. Creation/resume inside a window starts from now; a target outside a window moves to the next window's start + a full interval. Waiting survives breaks within the day but resets on the next selected local date. Follow-up (`after_completion` only): when a cue has been shown (`displayed`/`submitted`) and `followUpMinutes` pass inside an active window with no answer, the runtime offers the **same occurrence** again as the next `round` and increments its `followUps`, at most 3 times; after that the occurrence simply stays pending (`state: "waiting"`). A snooze counts as an answer and resets `followUps` to 0. A startup/wake pass restarts the wait before the next follow-up (time the machine was off is not time the cue was ignored); `scheduledAt`, and so the overdue time, is untouched. Snooze keeps the same occurrence with a new round; a fixed snooze reaching the next grid slot merges into that slot. Snooze outside active hours or beyond the occurrence's local date is not sent; rolling reminders keep waiting. Pauses and edits invalidate old instances.

The runtime schedules work for the next due reminder, retry, periodic transition or day boundary. Changes reschedule the timer; a lightweight clock check every five seconds detects wake and clock jumps without an idle database scan. Startup/wake skips missed periodic reminders, with no catch-up notifications. A rolling timer that missed an undelivered occurrence starts from recovery time; an already delivered waiting occurrence persists within its active day. Nonexistent DST wall-clock slots are skipped, fixed folded slots fire only at their first occurrence. Rolling intervals use elapsed time within actual active UTC segments; a nonexistent window boundary does not discard its valid portion, and a fold that leaves the window restarts the interval at the next active segment. Rules retain their IANA timezone when the system zone changes.

### Away from the computer

`POST /v1/periodic-reminders/away` with `{ "minutes": n }` reports that the user was away from the computer for `n` minutes (the desktop host sends it when they come back after at least five minutes without input, or after the machine slept; it reads only the time since the last input). For every enabled `after_completion` rule that is active now and not paused today, a pending occurrence is closed as `completed` with `handledVia: "away"` and `nextFireAt` is recomputed from now, so the next cue is one full interval after the user sat down again. `fixed` rules, paused/disabled rules and rules outside their window are untouched. Reports shorter than three minutes are rejected (`400`). The call is not idempotent-keyed; repeating it only restarts the timer again. The user can turn the host-side reporting off with the `awayCountsAsBreak` desktop setting.

### Internal notch delivery

`periodic.fired` SSE includes the rule ID plus `related.occurrenceId` and `related.round`; `periodic.created` and `periodic.updated` refresh the management view without triggering task/calendar sync.

- `POST /v1/periodic-reminders/:id/claim`: `{ occurrenceId, round, token }`. Atomically selects notch delivery within three seconds of the offer, and accepts retries with the same token. Claim only when the App can display immediately on the pointer's current screen.
- `POST /v1/periodic-reminders/:id/receipt`: same fields plus `displayed: boolean`. Records actual display separately from user completion. A claimed card with no receipt after ten seconds is failed, without system fallback.
- Displaying is not answering. The App keeps a `displayed` occurrence whose `result` is still `pending` on the notch until it is completed, snoozed, paused, replaced by the rule's next occurrence or invalidated; there is no display timeout and no API action for "dismissed". Folding the cards into the notch's count changes nothing here.
- If no App claims within three seconds, the next scheduler pass selects a silent system notification. Selection and replay guards prevent competing channels. Each actual asynchronous system delivery rechecks active hours; an unsent occurrence that has left its window is marked missed and re-armed. A crash after channel selection may lose that occurrence; it never triggers catch-up delivery through a second channel.

Finished instance records are retained for 30 days; the current waiting/diagnostic record is retained. JSON exports include additive `periodicReminders` and `periodicOccurrences` arrays. Deleting a rule removes its instances.


## Cross-platform desktop preview

Existing `/v1` paths and CLI JSON shapes remain available, but task deletion now moves to Trash. SQLite migrates to schema v5 (v7 since the per-task checklist, focus-time and deferral data moved from `settings` keys into `task_checklists` / `task_stats` tables with `trash_` twins; v8 since the scheduler's per-reminder preview / quiet-hours deferral / follow-up state moved from the `reminder.delivery` settings JSON into delivery columns on `reminders` and `trash_reminders`); never point an older runtime at a migrated database. The Rust host reads the local connection file, restricts requests to its authenticated loopback API, and forwards parsed SSE events; the WebView receives task data but never the token. The portable client adds board, move/reset/undo and periodic claim/receipt/preview methods for existing endpoints.

On Windows, notification authorization reports the current system setting. Disabled notifications require the user to enable TodoCue in Settings; `request-authorization` does not pretend to present a macOS permission prompt. Notifications use `todocue://task/<id>?home=<registered-id>` and `todocue://periodic/<id>?home=<registered-id>`. The opaque directory identifier resolves through current-user installation records, never carries a token or a raw path, and must belong to the receiving installation. Unknown identifiers are rejected instead of opening the default data directory. Cold-launch targets wait for the renderer and local runtime before being consumed; warm launches are scoped to the same data directory. Legacy targets without the query continue to open the current installation's remembered directory. The standalone background service and notifier do not depend on the UI process.

[Migration and acceptance status](desktop-migration.md) records which behaviors are locally verified and which require Windows hardware.
