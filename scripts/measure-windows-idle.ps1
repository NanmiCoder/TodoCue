param(
  [Parameter(Mandatory = $true)][string]$Desktop,
  [string]$RuntimeRoot,
  [string]$RuntimeHost,
  [string]$Node = (Get-Command node.exe).Source,
  [ValidateRange(10,3600)][int]$Seconds = 120,
  [ValidateRange(5,300)][int]$Warmup = 30,
  [ValidateSet('default','notch','tray')][string]$Mode = 'default',
  [switch]$OpenAndHide,
  [string]$Report
)
$ErrorActionPreference = 'Stop'
$Desktop = (Resolve-Path -LiteralPath $Desktop).Path
if (!$RuntimeRoot) { $RuntimeRoot = Join-Path $PSScriptRoot '..' }
$RuntimeRoot = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$Node = (Resolve-Path -LiteralPath $Node).Path
if ($RuntimeHost) { $RuntimeHost = (Resolve-Path -LiteralPath $RuntimeHost).Path }
if (Test-Path -LiteralPath (Join-Path (Split-Path $Desktop) 'runtime')) { throw 'Use a standalone copy of the desktop executable without packaged bootstrap resources.' }
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ('todocue-idle-' + [Guid]::NewGuid().ToString('N'))
$previousHome = $env:TODOCUE_HOME
$previousProfile = $env:WEBVIEW2_USER_DATA_FOLDER
$previousLocal = $env:LOCALAPPDATA
$desktopProcess = $null
$revealProcess = $null
$serverProcess = $null

function Get-TreeIds {
  $processes = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
  $ids = @($desktopProcess.Id, $serverProcess.Id)
  do {
    $children = @($processes | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids } | ForEach-Object { $_.ProcessId })
    $ids += $children
  } while ($children.Count)
  return $ids | Sort-Object -Unique
}

function Get-Sample($ids) {
  $members = Get-Process -Id $ids
  $cpu = 0.0
  $resident = 0.0
  $privateBytes = 0.0
  foreach ($member in $members) {
    $cpu += $member.TotalProcessorTime.TotalMilliseconds
    $resident += $member.WorkingSet64
    $privateBytes += $member.PrivateMemorySize64
  }
  [pscustomobject]@{ cpuMs = $cpu; workingSetMiB = [Math]::Round($resident / 1MB, 3); privateMiB = [Math]::Round($privateBytes / 1MB, 3) }
}

try {
  New-Item -ItemType Directory -Path $sandbox | Out-Null
  $env:TODOCUE_HOME = $sandbox
  $env:LOCALAPPDATA = $sandbox
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $sandbox 'webview'
  if ($Mode -ne 'default') {
    @{notchEnabled = ($Mode -eq 'notch')} | ConvertTo-Json | Set-Content (Join-Path $sandbox 'desktop-preview-settings.json') -Encoding Ascii
  }
  $server = @{WorkingDirectory = $RuntimeRoot; WindowStyle = 'Hidden'; PassThru = $true; RedirectStandardError = (Join-Path $sandbox 'server.err')}
  if ($RuntimeHost) {
    if (!(Test-Path -LiteralPath (Join-Path (Split-Path $RuntimeRoot) 'TodoCueNotifier.exe'))) { throw 'Managed mode requires the packaged runtime and its adjacent TodoCueNotifier.exe.' }
    $manifest = @{
      home = $sandbox; nodePath = $Node; cliEntry = (Join-Path $RuntimeRoot 'packages/cli/dist/index.js')
      notifierPath = (Join-Path $sandbox 'disabled-notifier.exe'); port = 0
    } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $sandbox 'windows-runtime.json'), $manifest, [Text.UTF8Encoding]::new($false))
    $serverProcess = Start-Process @server -FilePath $RuntimeHost -ArgumentList ('--home "{0}"' -f $sandbox)
  } else {
    $serverProcess = Start-Process @server -FilePath $Node -ArgumentList 'packages/cli/dist/index.js serve --port 0'
  }
  $connectionPath = Join-Path $sandbox 'connection.json'
  for ($attempt = 0; $attempt -lt 150 -and !(Test-Path $connectionPath); $attempt++) {
    if ($serverProcess.HasExited) { throw (Get-Content (Join-Path $sandbox 'server.err') -Raw) }
    Start-Sleep -Milliseconds 100
  }
  $connection = Get-Content -LiteralPath $connectionPath -Raw | ConvertFrom-Json
  $owner = $connection.pid
  if ($RuntimeHost) { $owner = (Get-CimInstance Win32_Process -Filter "ProcessId=$owner").ParentProcessId }
  if ($owner -ne $serverProcess.Id -or $connection.baseUrl -notmatch '^http://127\.0\.0\.1:\d+$') { throw 'Unexpected server identity' }
  $api = $connection.baseUrl + '/v1'
  $headers = @{Authorization = 'Bearer ' + $connection.token}
  Invoke-RestMethod "$api/health" | Out-Null
  foreach ($index in 1..10) {
    $body = @{title = "Test task $index"; scheduledDate = (Get-Date -Format yyyy-MM-dd)} | ConvertTo-Json
    Invoke-RestMethod "$api/tasks" -Headers $headers -Method Post -ContentType 'application/json' -Body $body | Out-Null
  }
  $launch = @{FilePath = $Desktop; WorkingDirectory = $sandbox; WindowStyle = 'Hidden'; PassThru = $true}
  $desktopProcess = Start-Process @launch -ArgumentList '--background'
  if ($OpenAndHide) {
    Start-Sleep -Seconds 3
    if ($desktopProcess.HasExited) { throw 'Background desktop did not start' }
    $revealProcess = Start-Process @launch
    if (!$revealProcess.WaitForExit(8000) -or $revealProcess.ExitCode -ne 0) { throw 'Second launch did not forward to the resident instance' }
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
      $desktopProcess.Refresh()
      if ($desktopProcess.MainWindowTitle -eq 'TodoCue') { break }
      Start-Sleep -Milliseconds 100
    }
    if ($desktopProcess.MainWindowTitle -ne 'TodoCue') { throw 'Panel did not open on the resident instance' }
    Start-Sleep -Seconds 3
    if (!$desktopProcess.CloseMainWindow()) { throw 'Panel could not be closed' }
  }
  $settling = [Diagnostics.Stopwatch]::StartNew()
  Start-Sleep -Seconds $Warmup
  if ($RuntimeHost) {
    do {
      $descriptor = Get-Content -LiteralPath $connectionPath -Raw | ConvertFrom-Json
      if ($descriptor.windowsSleeping -and $descriptor.pid -eq $serverProcess.Id -and !(Get-Process -Id $connection.pid -ErrorAction SilentlyContinue)) { break }
      if ($settling.Elapsed.TotalSeconds -gt ($Warmup + 85)) { throw 'Runtime failed to enter managed sleep' }
      Start-Sleep -Milliseconds 500
    } while ($true)
  }
  $settling.Stop()
  if ($desktopProcess.HasExited -or $serverProcess.HasExited) { throw 'A process terminated during warmup' }
  $ids = @(Get-TreeIds)
  $names = @(Get-Process -Id $ids | ForEach-Object { $_.ProcessName })
  if ($RuntimeHost -and ($names -contains 'node' -or $names -contains 'msedgewebview2')) { throw 'Unexpected managed idle process' }
  if ($OpenAndHide -and $Mode -ne 'notch' -and $names -contains 'msedgewebview2') { throw 'WebView2 was not released after hiding the panel' }
  $initial = Get-Sample $ids
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $samples = @($initial)
  while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    Start-Sleep -Milliseconds ([Math]::Min(5000, [Math]::Max(1, $Seconds * 1000 - $clock.ElapsedMilliseconds)))
    $samples += Get-Sample $ids
  }
  $clock.Stop()
  if (Compare-Object $ids @(Get-TreeIds)) { throw 'Process membership changed; retry with more warmup' }
  $wake = [Diagnostics.Stopwatch]::StartNew()
  $board = Invoke-RestMethod "$api/board" -Headers $headers -TimeoutSec 20
  $wake.Stop()
  if ($board.all.Count -ne 10) { throw 'Unexpected board contents' }
  if ($RuntimeHost) {
    $resumed = Get-Content -LiteralPath $connectionPath -Raw | ConvertFrom-Json
    if ($resumed.windowsSleeping -or $resumed.pid -eq $connection.pid -or $resumed.token -cne $connection.token -or $resumed.baseUrl -ne $connection.baseUrl) { throw 'Wake failed to preserve the connection' }
  }
  $result = [ordered]@{
    mode = $Mode; openAndHide = $OpenAndHide.IsPresent; node = (& $Node -v); desktopSHA256 = (Get-FileHash $Desktop).Hash
    managed = [bool]$RuntimeHost; boardRequestMs = $wake.ElapsedMilliseconds
    warmupSeconds = [Math]::Round($settling.Elapsed.TotalSeconds, 3); seconds = [Math]::Round($clock.Elapsed.TotalSeconds, 3); processes = $names
    cpuMs = $samples[-1].cpuMs - $initial.cpuMs
    averageWorkingSetMiB = [Math]::Round(($samples | Measure-Object workingSetMiB -Average).Average, 3)
    averagePrivateMiB = [Math]::Round(($samples | Measure-Object privateMiB -Average).Average, 3)
    samples = $samples
  }
  if ($Report) { $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Report -Encoding Ascii }
  [pscustomobject]$result | Select-Object -ExcludeProperty samples | Format-List
} finally {
  foreach ($child in @($revealProcess, $desktopProcess, $serverProcess)) {
    if ($child -and !$child.HasExited) { $child.Kill(); $child.WaitForExit() }
  }
  $env:TODOCUE_HOME = $previousHome
  $env:LOCALAPPDATA = $previousLocal
  $env:WEBVIEW2_USER_DATA_FOLDER = $previousProfile
  if ((Test-Path -LiteralPath $sandbox) -and (Resolve-Path -LiteralPath $sandbox).Path -eq $sandbox -and (Split-Path $sandbox -Leaf) -match '^todocue-idle-[0-9a-f]{32}$') {
    Start-Sleep -Seconds 2
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
  }
}
