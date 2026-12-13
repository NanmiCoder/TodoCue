import type { CreateTaskInput } from "@todocue/shared";
import { capturePayload, captureProblem, parseCapture, type CaptureClock, type CaptureDraft } from "./captureParser.js";
import { describeError, errorCode } from "./errors.js";

export interface CaptureRow {
  key: string;
  source: string;
  draft: CaptureDraft;
  savedId?: string;
  error?: string;
}

export function previewCaptures(text: string, clock: CaptureClock, existing: CaptureRow[] = []): CaptureRow[] {
  const previous = new Map<string, CaptureRow[]>();
  for (const row of existing) {
    const group = previous.get(row.source) ?? [];
    group.push(row);
    previous.set(row.source, group);
  }
  return text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean).map(source => {
    const previousRow = previous.get(source)?.shift();
    return previousRow ?? { key: crypto.randomUUID(), source, draft: parseCapture(source, clock) };
  });
}

interface CaptureWriter {
  createTask(input: CreateTaskInput, options: { idempotencyKey: string }): Promise<{ task: { id: string } }>;
  saveEstimate(taskId: string, minutes: number): Promise<void>;
}

export async function submitCaptures(rows: CaptureRow[], language: string, writer: CaptureWriter): Promise<CaptureRow[]> {
  const failed: CaptureRow[] = [];
  for (const row of rows) {
    let savedId = row.savedId;
    try {
      const invalid = captureProblem(row.draft, language);
      if (invalid) throw new Error(invalid);
      if (!savedId) {
        const { task } = await writer.createTask(capturePayload(row.draft), { idempotencyKey: row.key });
        savedId = task.id;
      }
      if (row.draft.estimate !== "") await writer.saveEstimate(savedId, Number(row.draft.estimate));
    } catch (error) {
      const message = errorCode(error) === "IDEMPOTENCY_MISMATCH"
        ? (language === "en" ? "The original task was saved. Check it on your board." : "原任务已保存，请在任务列表中检查。")
        : describeError(error, language);
      failed.push({ ...row, savedId, error: message });
    }
  }
  return failed;
}
