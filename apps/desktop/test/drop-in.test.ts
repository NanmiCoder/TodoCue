import { describe, expect, it } from "vitest";
import { dropTask } from "../src/dropIn.js";

const today = "2026-09-07";
describe("dropping onto the panel", () => {
  it("turns files into one task that carries them", () => {
    expect(dropTask({ files: [{ name: "季度报告.pdf", type: "application/pdf", size: 10, dataBase64: "YQ==" }] }, today, "zh-CN")).toEqual({
      kind: "files", input: { title: "处理「季度报告」", scheduledDate: today, attachments: [{ name: "季度报告.pdf", mediaType: "application/pdf", dataBase64: "YQ==" }] },
    });
    expect(dropTask({ files: [{ name: "a.txt", type: "", size: 1 }, { name: "b.txt", type: "", size: 1 }] }, today, "en")?.kind).toBe("files");
    expect(dropTask({ files: [{ name: "big.mov", type: "video/quicktime", size: 11 * 1024 * 1024 }] }, today, "zh-CN"))
      .toEqual({ kind: "problem", message: "每个文件不能超过 10 MB。" });
  });

  it("makes a link a task to look at, a line a title, and sends several lines to capture", () => {
    expect(dropTask({ files: [], uri: "# comment\nhttps://www.example.com/post/1" }, today, "zh-CN"))
      .toEqual({ kind: "text", input: { title: "看看 example.com", notes: "https://www.example.com/post/1", scheduledDate: today } });
    expect(dropTask({ files: [], text: "  回复王总的邮件  " }, today, "zh-CN")).toEqual({ kind: "text", input: { title: "回复王总的邮件", scheduledDate: today } });
    expect(dropTask({ files: [], text: "一\n二" }, today, "zh-CN")).toEqual({ kind: "lines", text: "一\n二" });
    expect(dropTask({ files: [] }, today, "zh-CN")).toBeNull();
  });
});
