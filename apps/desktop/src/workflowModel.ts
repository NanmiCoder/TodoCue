import {
  WorkflowContext, WorkflowSignal, workflowUrl,
  type Task, type WorkflowEventKind, type WorkflowWait,
} from "@todocue/shared";
import type { WorkspaceProps } from "./workspace.js";

type Language = WorkspaceProps["language"];
type Label = [string, string];
export const workflowFields: Record<keyof WorkflowContext, Label> = {
  directory: ["工作目录", "Working folder"],
  repository: ["Git 仓库", "Git repository"],
  branch: ["分支", "Branch"],
  file: ["文件", "File"],
  line: ["行号", "Line"],
  conversationUrl: ["AI 对话", "AI conversation"],
  webUrl: ["网页", "Web page"],
  progress: ["已完成", "Completed"],
  blockers: ["阻塞点", "Blockers"],
  nextStep: ["下一步", "Next step"],
};

export const workflowKinds: Record<WorkflowEventKind, Label> = {
  build: ["构建结束", "Build finished"],
  test: ["测试结束", "Tests finished"],
  pr: ["PR 合并", "PR merged"],
  file: ["文件生成", "File generated"],
  reply: ["收到回复", "Reply received"],
};

export function workflowLocation(context: WorkflowContext): string {
  return context.file ? context.file + (context.line ? `:${context.line}` : "") : "";
}

export function workflowHandoff(
  task: Pick<Task, "title" | "project">, context: WorkflowContext, language: Language, includeReferences = false,
): string {
  const index = language === "en" ? 1 : 0;
  const sections: string[] = [index ? "# AI handoff" : "# AI 工作交接"];
  const section = (label: string, value?: string | null) => {
    const literal = (value || "—").split(/\r\n?|\n/).map(line => `    ${line}`).join("\n");
    sections.push(`## ${label}\n\n${literal}`);
  };
  section(index ? "Project" : "项目", task.project);
  section(index ? "Task" : "任务", task.title);
  for (const key of ["progress", "blockers", "nextStep"] as const) {
    section(workflowFields[key][index], context[key]);
  }
  if (includeReferences) {
    for (const key of ["directory", "repository", "branch", "file", "conversationUrl", "webUrl"] as const) {
      const value = key === "file" ? workflowLocation(context) : context[key];
      if (value) section(workflowFields[key][index], workflowUrl(value) ? value.split(/[?#]/)[0] : value);
    }
  }
  return sections.join("\n\n");
}

export function workflowExample(taskId: string, wait: WorkflowWait): string {
  if (!/^t_[a-z0-9]+$/.test(taskId) || wait.status !== "waiting") throw new Error("Invalid workflow wait");
  const { waitId, kind } = WorkflowSignal.parse({ waitId: wait.waitId, kind: wait.kind });
  const code = [
    "const path=require('node:path'),home=process.env.TODOCUE_HOME||path.join(require('node:os').homedir(),'.todocue');",
    "const {baseUrl,token}=JSON.parse(require('node:fs').readFileSync(path.join(home,'connection.json'),'utf8'));",
    String.raw`const local=/^http:\/\/127\.0\.0\.1:([0-9]{1,5})$/.exec(baseUrl);`,
    "if(local===null)throw Error('Expected local TodoCue');",
    `const data=JSON.stringify({waitId:'${waitId}',kind:'${kind}'});`,
    "require('node:http').request({hostname:'127.0.0.1',port:Number(local[1]),method:'POST',agent:false,",
    `path:'/v1/tasks/${taskId}/workflow/events',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}},`,
    "response=>{if(response.statusCode===200)response.pipe(process.stdout);else{response.resume();process.exitCode=1}}).end(data);",
  ];
  return `node -e "${code.join("")}"`;
}

export function parseWorkflowForm(form: FormData) {
  const values = Object.fromEntries([...form].filter(([, value]) => String(value).trim()));
  return WorkflowContext.safeParse({ ...values, ...(values.line ? { line: Number(values.line) } : {}) });
}
