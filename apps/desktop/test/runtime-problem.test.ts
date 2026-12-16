import { describe, expect, it } from "vitest";
import { runtimeProblem } from "../src/runtimeProblem.js";

describe("runtimeProblem", () => {
  it("names the cause a recorded start failure gives, with what to do", () => {
    expect(runtimeProblem("Runtime failed to start [SQLITE_BUSY]: database is locked", "zh-CN"))
      .toEqual({ reason: "数据库正被其他程序占用", advice: expect.stringContaining("重试") });
    expect(runtimeProblem("Runtime failed to start [SQLITE_NOTADB]: file is not a database", "en")?.reason).toBe("The database file is damaged");
    expect(runtimeProblem("Runtime failed to start [SQLITE_CORRUPT]: database disk image is malformed", "zh-CN")?.reason).toBe("数据库文件已损坏");
    expect(runtimeProblem("Runtime failed to start [EPERM]: operation not permitted, open 'C:\\x'", "zh-CN")?.reason).toBe("没有权限读写数据目录");
    expect(runtimeProblem("Runtime failed to start [ENOSPC]: no space left on device", "en")?.reason).toBe("The disk is full");
    expect(runtimeProblem("Runtime failed to start: This database requires a newer version of TodoCue", "zh-CN")?.reason).toBe("数据来自更新版本的 TodoCue");
    expect(runtimeProblem("Runtime failed to start: TodoCue runtime already running (pid 4) at http://127.0.0.1:47831", "zh-CN")?.reason)
      .toBe("另一个 TodoCue 后台服务正在使用这个数据目录");
    expect(runtimeProblem("Runtime failed to start [HOST]: Runtime manifest belongs to another data directory", "zh-CN")?.reason).toBe("后台服务没能启动");
    expect(runtimeProblem("Packaged runtime missing: C:\\TodoCue\\runtime\\bin\\node.exe. Reinstall TodoCue.", "en")?.advice).toBe("Reinstall TodoCue.");
  });

  it("falls back to the generic banner for a plain disconnect", () => {
    expect(runtimeProblem("Runtime disconnected", "zh-CN")).toBeNull();
    expect(runtimeProblem(undefined, "zh-CN")).toBeNull();
  });
});
