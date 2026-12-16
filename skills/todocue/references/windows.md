# TodoCue on Windows

Run on the user's Windows host, as the same user as the desktop app. Use one transport (CLI **or** configured MCP) per operation. Never read connection files, print credentials, edit SQLite, or run `serve` alongside the installed runtime.

## Connect from PowerShell

Prefer an explicit user-selected home over `TODOCUE_HOME`, then the default below. Use `$dataHome`, not the read-only `$HOME`. Replace `$install` if the app was installed elsewhere. Use only a trusted installed launcher. No global Node installation is required.

```powershell
$dataHome = if ($env:TODOCUE_HOME) { $env:TODOCUE_HOME } else { Join-Path $env:USERPROFILE '.todocue' }
$dataHome = (Resolve-Path -LiteralPath $dataHome -ErrorAction Stop).ProviderPath
$install = Join-Path $env:LOCALAPPDATA 'Programs\TodoCue'
$cli = Join-Path $dataHome 'bin\todocue.exe'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { $cli = Join-Path $install 'todocue-cli.exe' }
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { $cli = (Get-Command todocue.exe -CommandType Application -ErrorAction Stop).Source }
$base = @('--home', $dataHome, '--json')
$previousEncoding = [Console]::OutputEncoding
try {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  $raw = & $cli @base context
  if ($LASTEXITCODE -ne 0) { throw 'TodoCue context failed' }
  $context = $raw | ConvertFrom-Json
  $context | Select-Object localNow, today, timezone
} finally { [Console]::OutputEncoding = $previousEncoding }
```

Use the same UTF-8 guard for JSON containing Chinese in Windows PowerShell 5.1. Check `$LASTEXITCODE` before parsing stdout; keep stderr separate. Use literal strings and argument arrays, not `Invoke-Expression`, command concatenation or Unix line continuations. Quote comma-separated weekdays, e.g. `'mon,wed,fri'`. Pass each absolute attachment path as one argument with its own `--attach`.

If the home is absent or no CLI is installed, do not create a substitute or switch databases. For first launch open the installed desktop app with the requested home. If the wrapper is missing from PATH after installation, the absolute paths above work without restarting PowerShell. A sleeping packaged runtime starts on a business request; a missing Node process alone is not an error. When the default port is taken or reserved by Windows, the runtime listens on another one; the CLI finds it automatically, so do not assume 47831 or probe ports. On failure run `& $cli @base doctor`. Only for an installed, stopped service use `& $cli @base service start` and retry `context` once. Never echo raw JSON service status from older builds.

For an MCP client use the **absolute** installed `todocue-cli.exe` as the program and `['--home', absoluteHome, 'mcp']` as separate arguments. Do not add `--json`, shell quoting, or environment placeholders the client cannot expand. Keep stdio for MCP messages.

## Write and verify

Resolve the actual dates in the runtime context. Examples below are alternatives, not a sequence to execute by default. `$instant` must be a future ISO timestamp with an explicit offset, `$task` the current `show` result's `task` object. Reuse `$key` only for an identical retry. Use the main Skill's compatibility fallback if `& $cli --home $dataHome snooze --help` lacks `--expect`.

```powershell
$key = [guid]::NewGuid().ToString('N')
$create = @('add', '整理会议纪要', '--priority', 'high', '--remind', $instant, '--idempotency-key', $key)
& $cli @base @create
& $cli @base list --query '会议纪要'
& $cli @base edit $task.id --priority none --clear-estimate --expect $task.version
& $cli @base reminders --task $task.id
& $cli @base snooze $task.id --minutes 37 --expect $task.version
& $cli @base snooze $task.id --until $instant --expect $task.version
```

For field names and compatibility with older installs, see [task fields](task-fields.md). The example creates a 紧急 task with a reminder. Use `--priority high` only when requested.

“稍后 37 分钟” means a duration; “明天下午三点再提醒” means a specific instant. Use only one of `--minutes` or `--until`. Snooze changes only the reminder. A plan (`--date` / `--at`) and a deadline (`--due` / `--due-at`) are independent; neither creates an alert. Do not infer urgency from a deadline. Verify the returned `reminderAt` in the task's timezone. For interval habits, follow [periodic reminders](periodic-reminders.md), not task snooze.

## Open the right window

Only when asked to open the app, a task or a habit: a `todocue:` URL takes precedence over `--home`. Unscoped links can open the most recently registered profile. Match the trusted installation and selected directory to one registration; never guess an ID. Use only an ID returned for that home by CLI/MCP.

```powershell
$registry = Join-Path $env:LOCALAPPDATA 'TodoCue\homes'
$entries = @(Get-ChildItem -LiteralPath $registry -Filter '*.json' -File -ErrorAction Stop | ForEach-Object {
  Get-Content -LiteralPath $_.FullName -Encoding UTF8 -Raw | ConvertFrom-Json
} | Where-Object { $_.home -eq $dataHome -and $_.runtimeRoot -eq (Join-Path $install 'runtime') -and $_.id -cmatch '^[0-9a-f]{12}$' })
if ($entries.Count -ne 1) { throw 'No unique registration for this TodoCue home' }
$profileId = $entries[0].id
$taskId = $task.id
if ($taskId -cnotmatch '^[A-Za-z0-9_-]{1,128}$') { throw 'Invalid task ID' }
Start-Process "todocue://task/${taskId}?home=$profileId"
```

For a rule use `todocue://periodic/${ruleId}?home=$profileId` with the same ID validation. For just the panel use `todocue://open?home=$profileId`. Without a unique registration, open only the selected home with `& (Join-Path $install 'todocue-desktop.exe') --home $dataHome` (no URL); do not fall back to a different profile. Never construct, log or replay notification action tickets.

## Notifications

Use `& $cli @base reminders --task $task.id` and `& $cli @base doctor`. Inspect `checks` and, if present, `runtime.notifier` (`available`, `registered`, `authorization`, `detail`, `visible`). A submitted notification does not prove a visible banner. Check Windows Do not disturb, app quiet hours, focus and privacy. A hidden or redacted title is not a failed delivery. In this build, important (`medium`) tasks can alert 10 minutes early; urgent (`high`) tasks can follow up twice at 5-minute intervals. Normal and low do not repeat. Simultaneous alerts may be grouped.

- `DisabledForApplication` / `DisabledForUser`: review Settings → System → Notifications and the TodoCue switch. When the user requests the settings page, run `& $cli @base doctor --open-notification-settings`.
- `DisabledByGroupPolicy`: report the administrative restriction; do not try to bypass it.
- `DisabledByManifest`, missing helper or missing registration: reopen the installed app, recheck, then recommend repairing that installation if still broken. `unknown` is inconclusive, not permission denial.
- To find the desktop strip, hide the panel and approach the configured screen edge. Full-screen apps and temporary hiding can suppress it. For a requested test use Settings → Notifications in the app, not a dummy personal task.
