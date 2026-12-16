import { describe, expect, it, vi } from "vitest";
import type { CreateTaskInput } from "@todocue/shared";
import { previewCaptures, submitCaptures } from "../src/captureBatch.js";

const clock = { now: "2026-12-12T04:55:16.000Z", timezone: "America/New_York" };

function fakeWriter() {
  return {
    createTask: vi.fn(async (input: CreateTaskInput, _options: { idempotencyKey: string }) => ({ task: { id: input.title } })),
    saveEstimate: vi.fn(async (_taskId: string, _minutes: number) => {}),
  };
}

describe("smart capture batches", () => {
  it("keeps duplicate lines independent and preserves edited previews and relative times", () => {
    const text = "20分钟后检查部署结果\r\n\r\n  开会  \r\n开会";
    const rows = previewCaptures(text, clock);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map(row => row.key)).size).toBe(3);
    rows[1]!.draft.title = "准备会议";
    const later = { ...clock, now: "2026-12-12T05:00:00.000Z" };
    const updated = previewCaptures(`${text}\n提交方案 #工作`, later, rows);
    expect(updated.slice(0, 3)).toEqual(rows);
    expect(updated[2]!.draft.title).toBe("开会");
    expect(updated[3]!.draft.project).toBe("工作");
  });

  it("continues after a failed create and retries only that request with the same key", async () => {
    const writer = fakeWriter();
    writer.createTask.mockResolvedValueOnce({ task: { id: "first" } }).mockRejectedValueOnce(new Error("Disconnected"));
    const rows = previewCaptures("First\nSecond\nThird", clock);
    const failed = await submitCaptures(rows, "en", writer);
    expect(failed).toMatchObject([{ source: "Second", error: "Disconnected" }]);
    expect(await submitCaptures(failed, "en", writer)).toEqual([]);
    expect(writer.createTask.mock.calls.map(([input]) => input.title)).toEqual(["First", "Second", "Third", "Second"]);
    expect(writer.createTask.mock.calls[3]![1]).toEqual(writer.createTask.mock.calls[1]![1]);
    expect(writer.saveEstimate).not.toHaveBeenCalled();
  });

  it("keeps the same identity after edits so a lost response cannot produce duplicates", async () => {
    const writer = fakeWriter();
    writer.createTask.mockRejectedValueOnce(new Error("Disconnected")).mockRejectedValueOnce({ code: "IDEMPOTENCY_MISMATCH" });
    const failed = await submitCaptures(previewCaptures("Read #Notes", clock), "en", writer);
    failed[0]!.draft.project = "Work";
    expect(await submitCaptures(failed, "en", writer)).toMatchObject([{ error: expect.stringContaining("original task was saved") }]);
    expect(writer.createTask.mock.calls[1]![0].project).toBe("Work");
    expect(writer.createTask.mock.calls[1]![1]).toEqual(writer.createTask.mock.calls[0]![1]);
  });

  it("does not recreate the task if only its estimate failed", async () => {
    const writer = fakeWriter();
    writer.saveEstimate.mockRejectedValueOnce(new Error("写入失败"));
    const rows = previewCaptures("修复登录问题 !高 预计30分钟\n提交方案", clock);
    const failed = await submitCaptures(rows, "zh-CN", writer);
    expect(failed).toMatchObject([{ savedId: "修复登录问题", error: "写入失败" }]);
    expect(await submitCaptures(failed, "zh-CN", writer)).toEqual([]);
    expect(writer.createTask).toHaveBeenCalledTimes(2);
    expect(writer.saveEstimate.mock.calls).toEqual([["修复登录问题", 30], ["修复登录问题", 30]]);
  });

  it("rejects invalid drafts locally and accepts corrections without reparsing", async () => {
    const writer = fakeWriter();
    const rows = previewCaptures("明天 #工作\n写周报", clock);
    const failed = await submitCaptures(rows, "zh-CN", writer);
    expect(failed).toMatchObject([{ source: "明天 #工作", error: "请输入任务标题" }]);
    expect(writer.createTask).toHaveBeenCalledTimes(1);
    failed[0]!.draft.title = "检查进度";
    expect(await submitCaptures(failed, "zh-CN", writer)).toEqual([]);
    expect(writer.createTask.mock.calls[1]![0]).toMatchObject({ title: "检查进度", project: "工作", scheduledDate: "2026-12-12" });
  });
});
