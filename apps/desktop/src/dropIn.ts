import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_TASK_ATTACHMENT_BYTES, type CreateTaskInput } from "@todocue/shared";

/**
 * Dropped onto the panel: files become one task carrying them; a link becomes a task to look at
 * it; one line of text becomes a task with that title; several lines go to the capture page.
 */
export type Dropped =
  | { kind: "files"; input: CreateTaskInput }
  | { kind: "text"; input: CreateTaskInput }
  | { kind: "lines"; text: string }
  | { kind: "problem"; message: string };

const stem = (name: string) => name.replace(/\.[^.]+$/, "") || name;

export function dropTask(
  drop: { files: { name: string; type: string; size: number; dataBase64?: string }[]; uri?: string; text?: string },
  today: string,
  language: string,
): Dropped | null {
  const en = language === "en";
  if (drop.files.length) {
    if (drop.files.length > MAX_ATTACHMENTS) return { kind: "problem", message: en ? `At most ${MAX_ATTACHMENTS} files per task.` : `一个任务最多 ${MAX_ATTACHMENTS} 个附件。` };
    if (drop.files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) return { kind: "problem", message: en ? "Each file must be 10 MB or smaller." : "每个文件不能超过 10 MB。" };
    if (drop.files.reduce((sum, file) => sum + file.size, 0) > MAX_TASK_ATTACHMENT_BYTES) return { kind: "problem", message: en ? "The files add up to more than 30 MB." : "这些文件合计超过 30 MB。" };
    const title = drop.files.length === 1 ? (en ? `Go through “${stem(drop.files[0]!.name)}”` : `处理「${stem(drop.files[0]!.name)}」`)
      : en ? `Go through ${drop.files.length} files` : `处理 ${drop.files.length} 个文件`;
    return { kind: "files", input: { title, scheduledDate: today, attachments: drop.files.map((file) => ({
      name: file.name, ...(file.type && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? { mediaType: file.type } : {}), dataBase64: file.dataBase64 ?? "",
    })) } };
  }
  const link = drop.uri?.split(/\r?\n/).find((line) => /^https?:\/\//i.test(line.trim()))?.trim();
  if (link && URL.canParse(link)) {
    const url = new URL(link);
    return { kind: "text", input: { title: en ? `Look at ${url.hostname.replace(/^www\./, "")}` : `看看 ${url.hostname.replace(/^www\./, "")}`, notes: link, scheduledDate: today } };
  }
  const text = drop.text?.trim();
  if (!text) return null;
  if (/[\r\n]/.test(text)) return { kind: "lines", text };
  return { kind: "text", input: { title: text.slice(0, 500), scheduledDate: today } };
}

/** Read a dropped file as standard base64, in chunks (large files overflow String.fromCharCode). */
export async function fileBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
