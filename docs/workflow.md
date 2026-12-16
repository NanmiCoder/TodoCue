# Workflow & context

Open **Workflow & context** in the desktop toolbox, select a task and choose **Add context**. Save a working folder, local Git folder or HTTPS repository, branch, file and line, AI conversation or web page. The desktop app opens an HTTPS link in your browser only on request. It shows a local folder in the file manager, reveals a file and copies `path:line`, or copies a branch name. It never launches the file, runs a command or checks out a branch. In a browser preview these actions only copy text.

**Copy Markdown** uses the project, task title, completed work, blockers and next step. It excludes task notes, paths, branch and links by default. Opting into references strips URL queries and fragments from the handoff, not from the locally saved link. Review the preview before sharing: free text and URL paths can still contain private information. Context is stored in local SQLite, not a credential vault. Do not save passwords, tokens or signed URLs. TodoCue does not send the handoff to an AI service.

## Wait for one local event

Choose **Set wait**, expand **Local callback · Node.js 24+** and copy the command into a trusted local tool's completion step. Run it only when the event actually happens. The command reads the local token at runtime; it does not put the token on your clipboard. After rearming, copy the new command. The old one cannot trigger the new wait.

TodoCue does not poll Git hosts, watch files, read messages or run builds. Your local tool reports a finished build (`build`), finished test run (`test`), merged pull request (`pr`), generated file (`file`) or received reply (`reply`). Do not expose the local API to a remote runner or forward the connection file to one.

## Local API

Use the [local connection and Bearer token](api.md#connection). All three endpoints require a loopback client and `Authorization: Bearer <token>`. Send JSON with `Content-Type: application/json`.

- `GET /v1/tasks/:id/workflow` returns `{ version, context, wait }`. A new workflow starts at version `0`, with `{}` and `null`. This version is independent of the task version.
- `PATCH /v1/tasks/:id/workflow` requires `expectedVersion` and at least one of `context` or `wait`. Omitted fields stay unchanged. `context` replaces the entire context; `{}` clears it. Set `wait` to an event kind to arm or replace a wait for an open task, or `null` to cancel it. The response is the updated workflow. On a version conflict, read again before editing.
- `POST /v1/tasks/:id/workflow/events` accepts only `{ waitId, kind }` for the active wait. No logs, output, reply text or callback URLs are needed. A mismatched, replaced or cancelled wait returns `409`. Leaving `todo` clears the wait; deleting the task deletes its workflow. Ordinary scheduled reminders are independent.

Example PATCH body for a fresh workflow:

```json
{
  "expectedVersion": 0,
  "context": {
    "directory": "/Users/alex/work",
    "repository": "/Users/alex/work/app",
    "branch": "feature/search",
    "file": "/Users/alex/work/app/src/search.ts",
    "line": 42,
    "conversationUrl": "https://example.org/chat/123",
    "webUrl": "https://example.org/issues/42",
    "progress": "Added the search index.",
    "blockers": "Waiting for tests.",
    "nextStep": "Review the results."
  },
  "wait": "test"
}
```

All context fields are optional. Use absolute local paths without parent traversal, a positive integer line with a file, and HTTPS URLs without embedded credentials. A wait has `waitId` (UUID), `kind`, `receivedAt` (initially `null`) and `status` (initially `waiting`).

The first matching event consumes the wait before the notification attempt. The response is `{ triggered: true, status }`; repeating the same signal returns `{ triggered: false, status }` without another attempt. `received` means the claim was persisted, not that delivery finished. `submitted` means the notifier accepted the request, not that the OS displayed it. `quiet` records the event during quiet hours or active focus without a later alert. `failed` records a failed submission. There is no automatic retry after a failure or interruption. Privacy mode hides the task title and event details in notifications.

## Script example (Node.js 24+)

Save this as `workflow.mjs` on the machine running TodoCue. Replace `t_abc123` with an open task's ID. Run `node workflow.mjs t_abc123 build` to arm the wait. Keep the printed `waitId` for that job. When it finishes, run `node workflow.mjs t_abc123 build WAIT_ID` with that UUID. Do not look up the newest wait ID at completion: it might belong to a different job.

```js
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const [taskId, kind, waitId] = process.argv.slice(2);
if (!/^t_[a-z0-9]+$/.test(taskId) || !["build", "test", "pr", "file", "reply"].includes(kind)) {
  throw Error("Expected a task ID and an event kind");
}
const home = process.env.TODOCUE_HOME || join(homedir(), ".todocue");
const { baseUrl, token } = JSON.parse(readFileSync(join(home, "connection.json"), "utf8"));
const local = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})$/.exec(baseUrl);
if (!local || !token) throw Error("Expected local TodoCue connection");

function call(method, body) {
  return new Promise((resolve, reject) => {
    const client = request({
      hostname: "127.0.0.1", port: Number(local[1]), agent: false, method,
      path: `/v1/tasks/${taskId}/workflow${method === "POST" ? "/events" : ""}`,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(Error(`TodoCue HTTP ${response.statusCode}`));
        return;
      }
      let data = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve(data));
    });
    client.on("error", reject);
    client.end(body ? JSON.stringify(body) : undefined);
  }).then(JSON.parse);
}

if (waitId !== undefined) {
  console.log(await call("POST", { waitId, kind }));
} else {
  const current = await call("GET");
  if (current.wait?.status === "waiting") throw Error("Cancel the existing wait first");
  const updated = await call("PATCH", { expectedVersion: current.version, wait: kind });
  console.log(updated.wait.waitId);
}
```
