import { TodoCueClient as PortableClient } from "@todocue/client";
import type { ConnectionInfo } from "@todocue/shared";
import { readJsonFile, resolveHome, runtimePaths } from "./config.js";
export type { ClientOptions, RequestOptions } from "@todocue/client";
export class TodoCueClient extends PortableClient {
  /** `origin` marks this client's writes (`cli`, `mcp:<client>`); the desktop app shows and can undo them. */
  static fromHome(home?: string, origin?: string): TodoCueClient | null {
    const info = readJsonFile<ConnectionInfo>(runtimePaths(resolveHome(home)).connection);
    return info?.baseUrl && info.token ? new TodoCueClient({ baseUrl: info.baseUrl, token: info.token, origin }) : null;
  }
}
