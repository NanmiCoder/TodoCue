/**
 * Why the app cannot reach its background service, in words a person can act on. The input is the
 * host's status message: a setup error, "Runtime failed to start [CODE]: …" recorded by the runtime
 * or its Windows host, or a connection error. Pure, so every case is testable.
 */
export interface RuntimeProblem {
  /** One short sentence: what is wrong. */
  reason: string;
  /** What to do about it. */
  advice: string;
}

type Rule = [RegExp, [string, string], [string, string]];

const rules: Rule[] = [
  [/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i,
    ["数据库正被其他程序占用", "The database is in use by another program"],
    ["关闭其他 TodoCue 窗口，或暂停同步盘对数据目录的同步，再点重试。", "Close other TodoCue windows, or pause cloud sync of the data folder, then retry."]],
  [/SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database/i,
    ["数据库文件已损坏", "The database file is damaged"],
    ["数据目录的 backups 文件夹里有自动备份，可用它替换 todocue.sqlite 后重试。", "The data folder's backups folder has automatic copies: replace todocue.sqlite with one, then retry."]],
  [/SQLITE_FULL|ENOSPC|disk is full/i,
    ["磁盘空间不足", "The disk is full"],
    ["清理磁盘空间后点重试。", "Free up disk space, then retry."]],
  [/SQLITE_CANTOPEN|SQLITE_READONLY|SQLITE_PERM|EPERM|EACCES|permission denied|access is denied/i,
    ["没有权限读写数据目录", "TodoCue can’t read or write its data folder"],
    ["检查数据目录是否被安全软件拦截或设为只读，再点重试。", "Check that security software isn’t blocking the data folder and that it isn’t read-only, then retry."]],
  [/SQLITE_IOERR|disk I\/O error/i,
    ["读写数据库时出错", "The database couldn’t be read or written"],
    ["数据目录放在网络盘或同步盘上时常见，建议移到本机磁盘后重试。", "This often happens when the data folder is on a network or synced drive: move it to a local disk and retry."]],
  [/requires a newer version of TodoCue/i,
    ["数据来自更新版本的 TodoCue", "This data comes from a newer TodoCue"],
    ["请安装最新版本的 TodoCue。", "Install the latest version of TodoCue."]],
  [/already running/i,
    ["另一个 TodoCue 后台服务正在使用这个数据目录", "Another TodoCue service is using this data folder"],
    ["退出其他 TodoCue（包括命令行里运行的 todocue serve），再点重试。", "Quit the other TodoCue (including a todocue serve in a terminal), then retry."]],
  [/Packaged runtime missing|helper missing|Reinstall TodoCue|重新安装/i,
    ["TodoCue 的安装不完整", "TodoCue’s installation is incomplete"],
    ["请重新安装 TodoCue。", "Reinstall TodoCue."]],
  [/\[HOST\]/,
    ["后台服务没能启动", "The background service couldn’t start"],
    ["点重试；如果还是不行，请重新安装 TodoCue。", "Retry; if that doesn’t help, reinstall TodoCue."]],
];

export function runtimeProblem(message: string | null | undefined, language: string): RuntimeProblem | null {
  if (!message) return null;
  const en = language === "en" ? 1 : 0;
  for (const [pattern, reason, advice] of rules) if (pattern.test(message)) return { reason: reason[en], advice: advice[en] };
  return null;
}
