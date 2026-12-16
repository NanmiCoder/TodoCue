# 待办字段速查

先取 `context` 确认今天、当前时刻和时区。下表用于 `todocue --json add`、`edit`，或已配置的 `todocue_create_task`、`todocue_update_task`。同一次操作只走一个入口。

## 普通待办

| 用户原话或意图 | CLI | MCP 字段 | 修改或清除 |
|---|---|---|---|
| 标题 | `add '标题'`，编辑用 `--title '新标题'` | `title` | 创建必填，1–500 字符 |
| 备注 | `--notes '内容'` | `notes` | `--clear-notes` 或 null |
| 项目 | `--project '名称'` | `project` | `--clear-project` 或 null |
| 普通、低、重要、紧急 | `--priority none/low/medium/high` 中选一个值 | `priority` | 普通用 `none`，不可填 null |
| 预计用时 | `--estimate 45` | `estimateMinutes` | 0–43200 整数，`--clear-estimate` 或 null，0 表示零分钟 |
| 哪天做、几点做 | `--date YYYY-MM-DD` 或 `--at ISO` | `scheduledDate` 或 `scheduledAt` | 二选一，`--clear-schedule` 或两项都设为 null |
| 哪天截止、几点前交 | `--due YYYY-MM-DD` 或 `--due-at ISO` | `dueDate` 或 `dueAt` | 二选一，`--clear-due` 或两项都设为 null |
| 到时通知我 | `--remind ISO` | `reminderAt` | `--clear-remind` 或 null |
| 时区 | `--tz Asia/Shanghai` | `timezone` | 用 IANA 名称。编辑时未传仍沿用任务时区 |
| 新建时带文件 | 每份文件写一次 `--attach '绝对路径'` | `attachments` | MCP 传文件对象数组，见主文档的 Images and attachments |
| 编辑时增删文件 | `--attach '绝对路径'`、`--remove-attachment ID` 均可重复 | `addAttachments`、`removeAttachmentIds` | 先查附件 ID，可和任务字段一次提交 |
| 重试创建 | `--idempotency-key KEY` | `idempotencyKey` | 新操作新键，重试保持键和完整数据一致 |
| 更新指定任务 | `edit TASK_ID --expect VERSION` | `id`、`expectedVersion` | 来自刚查询的任务。遇到冲突先重读 |

修改时省略未提及的字段。选了某个计划或截止的日期，会替换同组的精确时刻，反之亦然。计划、截止、提醒三组独立。不要因“重要”或“有截止”就自行加提醒。只要求“提醒我”时不必补计划或截止。提醒请从返回的 `task.reminderAt` 和 `reminders --task TASK_ID` 核对。

- 普通、无优先级 → `none`。低 → `low`。重要、中 → `medium`。紧急、高 → `high`。
- 设置了提醒后，重要任务可提前 10 分钟预告。紧急任务到点时，开启的 Windows 常驻浮条可显示双脉冲。未处理时调度器最多再提醒两次，间隔 5 分钟。实际显示受通知设置、延迟和免打扰策略影响。
- 旧版先查 `edit --help`。若没有 `--clear-estimate`，可使用已配置 MCP 的 `estimateMinutes: null`。旧版单独移除一个附件用 `attachments remove TASK_ID ATTACHMENT_ID --expect VERSION`。若需原子替换，请用 MCP 更新或升级 CLI。

### 从一句话到一次写入

假设运行时今天是 2026-09-07，时区为 Asia/Shanghai。“明天九点评审，提前十分钟提醒我，紧急，预计四十五分钟”同时指定了计划和提醒。替换示例日期与操作键后执行。

```bash
todocue --json add '评审' --at '2026-09-08T09:00:00+08:00' --remind '2026-09-08T08:50:00+08:00' --priority high --estimate 45 --idempotency-key 'UNIQUE_OPERATION_KEY'
```

“评审改为普通，取消提醒，去掉预计时长，计划不变”先查询唯一匹配的任务，再替换 ID 和版本。

```bash
todocue --json edit TASK_ID --priority none --clear-remind --clear-estimate --expect VERSION
```

## 每日或每周都要完成一次的待办

| 设置 | CLI | MCP 创建字段 |
|---|---|---|
| 频率 | `--repeat daily` 或 `--repeat weekly --weekdays mon,wed,fri` | `repeat` 为 `{"kind":"daily"}` 或 `{"kind":"weekly","weekdays":[1,3,5]}`，周一为 1 |
| 每次计划时间 | `--time 09:00` | `scheduledTime` |
| 每次提醒时间 | `--remind-time 08:50` | `reminderTime` |
| 起止日期 | `--start YYYY-MM-DD --end YYYY-MM-DD` | `startDate`、`endDate`，截止日包含在内，可以省略结束日期 |

使用任务时区的本地时间。创建时须在未来 30 天生成窗口中有实例。系列不支持统一截止时间，附件只存到首个实例。编辑实例不会改变整个系列。修改重复规则需先核对已生成的任务，按用户意图停止旧系列、建立新系列。每月、按年和任意间隔的任务重复规则暂不支持，不能擅自改成每日。

## 范围

- “工作日每半小时提醒喝水”用[周期提醒](periodic-reminders.md)，不会生成一串待办。
- 完成、重新打开、取消、跳过、延后提醒、删除和停止系列使用主文档中的专用命令。删除前确认用户确实要求删除。
- 「拆成步骤」用 MCP 的 `todocue_add_checklist_items` 往任务的子清单追加步骤（每次最多 20 条，保留已有步骤）；CLI 没有对应命令。手动排序、从回收站还原及全局通知偏好属于桌面端其他操作，CLI 和 MCP 没有对应的写入工具。遇到这些需求说明范围，不要写进备注假装已经生效。
