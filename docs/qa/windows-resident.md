# Windows 常驻、提醒和升级验收

在独立的 Windows 测试账户或虚拟机中操作，使用示例任务。新安装和从旧版本升级各测一次。记录系统版本、架构、显示器缩放、构建提交和安装包类型。提交问题前请移除日志中的本地路径、访问令牌和真实任务标题。

## 构建与自动测试

在仓库根目录使用 PowerShell。需要 Node.js 24 或更高版本、Rust MSVC 工具链和 Tauri 的 Windows 构建依赖。打包需要联网获取依赖和 WebView2 安装资源。

```powershell
npm ci
npm run check
npm run desktop:check
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib runtime_reminder_round_trip -- --ignored
npm run windows:build
```

- 提醒集成测试使用临时数据目录，启动运行时并验证事件推送、浮条操作和任务状态。默认读取源码构建结果。要复测安装包，可在当前终端将 `TODOCUE_VERIFY_RUNTIME` 设为安装目录下含 `bin/node.exe` 和 `packages` 的 `runtime` 目录。
- [打包脚本](../../scripts/package-windows.mjs)在 `apps/desktop/build/` 生成两份安装程序和各自的 `.sha256`。用 `Get-FileHash -Algorithm SHA256` 比对文件。缺少 WebView2 时，`*-online-setup.exe` 需要联网下载，`*-<架构>-setup.exe` 内含离线安装程序。分别在干净快照中验证，离线测试应断开网络。
- [安装冒烟测试](../../scripts/smoke-windows-install.mjs)会执行真实安装、注册计划任务和卸载。仅在一次性 Windows 构建环境中运行。只想体验界面时可执行 `npm run dinggao:build`，生成的 `Dinggao.html` 使用浏览器本地数据，不验证桌面通知。

## 升级和回退

1. 在旧版创建带提醒、附件、子任务的样例。退出桌面程序并停止该数据目录对应的后台服务，复制**完整数据目录**，留一份未改动的副本。
2. 用测试副本启动新版，核对[数据库迁移](../../packages/engine/src/db.ts)前生成的 SQLite 备份和迁移后的版本 5。检查原有任务、附件、提醒及桌面偏好。删除样例后从回收站恢复，重启验证没有重复记录。
3. 回退前停止新版程序和服务，保留升级后的副本。在旧版恢复升级前的完整目录，避免让旧程序直接打开 v5 数据库。迁移前的 SQLite 备份不包含外部附件，回退后也不会带回升级后的编辑。

## 交互回归

| 场景 | 操作与预期 |
| --- | --- |
| 列表右键 | 对同一行分别测试鼠标和 Shift+F10。检查完成、稍后提醒、改期、编辑、取消任务与删除。按住菜单项片刻再松开，焦点短暂切换时也应只执行一次。点「删除…」后可按 Esc 放弃，确认后仅该项进入回收站。 |
| 浮条右键 | 在胶囊和展开清单上分别右击，按 Esc 或点击空白处应保留浮条。选择「打开主面板」验证跳转，选择「隐藏浮条 30 分钟」验证临时隐藏，再从主面板提前找回。 |
| 贴边与多屏 | 快速掠过保持收起，停稳约 250 毫秒直接展开清单。跨不同缩放的显示器拖动，松手才贴上最近的工作区边缘。切换跟随指针、固定屏和仅托盘，断开副屏后仍能找回入口。 |
| 快速添加 | 在空清单和非空清单各创建一条。中文输入法选词时按回车不提交。仅填标题应保存为普通、无提醒。选择紧急和明早提醒后，任务仍在今日，重启后优先级与提醒不变。 |
| 时间校验 | 按应用设置的时区输入自定义时间。过去的时间、夏令时跳过的时间和重复的时间应提示更正，并保留标题。 |
| 提醒与并发 | 让普通和紧急任务同时到点，检查倒计时、紧急双脉冲、约 5 秒收回和橙点重开。依次测试完成、延后、自定义分钟。多入口操作同一任务时不得重复完成或覆盖较新的编辑。 |
| 可见性与隐私 | 分别在详情、设置和工具页点击其他应用，主面板应收起。检查编辑、弹窗和菜单操作不被中断。验证隐私、勿扰、专注、全屏避让和减少动态效果，恢复时不重放旧提醒。 |
| 系统通知 | 先用通知设置中的测试入口检查系统权限。在真实到点通知中完成或延后，确认主面板与浮条同步。再次使用过期或已处理的操作不得更改任务。 |

[浮条交互说明与动图生成步骤](../design/windows-dinggao.md)列出了命中范围、拖动阈值和示例数据的生成方法。

## 空闲与唤醒

在测试账户安装后，退出已有桌面实例。将桌面可执行文件单独复制到临时目录，防止触发安装初始化。按实际安装位置修改 `$install`，保留原目录中的 `TodoCueNotifier.exe`。

```powershell
$install = Join-Path $env:LOCALAPPDATA 'Programs/TodoCue'
$work = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$desktop = Join-Path $work.FullName 'todocue-desktop.exe'
Copy-Item -LiteralPath (Join-Path $install 'todocue-desktop.exe') -Destination $desktop
$options = @{
  Desktop = $desktop
  RuntimeRoot = Join-Path $install 'runtime'
  RuntimeHost = Join-Path $install 'todocue-runtime.exe'
  Node = Join-Path $install 'runtime/bin/node.exe'
  Warmup = 150
  Seconds = 120
}
foreach ($mode in 'tray', 'notch') {
  ./scripts/measure-windows-idle.ps1 @options -Mode $mode -Report (Join-Path $work.FullName "$mode.json")
}
```

脚本为每轮生成独立的测试数据，检查托管运行时空闲时是否释放 Node 和 WebView2，再请求任务列表验证唤醒。用相同电源模式、相同构建对比整个进程树的 CPU 时间、平均工作集、专用内存和首次请求耗时。加上 `-OpenAndHide` 可覆盖打开主面板后再次收起的路径。

## 连不上后台服务

- 后台服务或 Windows 宿主启动失败时，原因写入数据目录的 `logs/startup-error.json`（`{code, message}`），下次成功启动时删除。桌面端离线时读取 15 分钟内的记录，横幅直接写出原因和处理方法（数据库被占用、损坏、无权限、磁盘满、另一个后台服务在用、安装不完整），原始文字留在悬停提示里。
- 配置的端口被占用或落在 Windows 保留端口段（Hyper-V、WSL、Docker 会成段保留）时，宿主改用系统分配的空闲端口，实际地址照常写入 `connection.json`。判断「后台服务是否已在运行」时同时校验本数据目录的令牌，旧地址上别的数据目录的服务不会被误认。
- 桌面端访问本机服务不走代理：环境变量里的 `HTTP_PROXY` / `ALL_PROXY` 曾让请求被转给代理而一直失败。
- 离线超过 20 秒后，桌面端自动重新安装并启动后台服务，间隔逐次加倍，最长 5 分钟；恢复连接后重置。
- 数据库打开失败时立即关闭文件句柄，避免本进程把文件锁住。
