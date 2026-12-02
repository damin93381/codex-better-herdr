import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { DispatchError } from "./model.js";
import { codexExecutable } from "./tui-chat.js";

const threadMetadata = z.object({ threadId: z.uuid().optional(), thread_id: z.uuid().optional() });
const readResult = z.object({ result: z.object({ thread: z.object({ id: z.uuid(), cwd: z.string().min(1) }) }) });
const rpcReply = z.object({ id: z.number(), result: z.unknown().optional() });

export async function launcherScope(metadata: unknown, signal: AbortSignal): Promise<{ threadId: string; cwd: string }> {
  const parsed = threadMetadata.safeParse(metadata);
  const threadId = parsed.data?.threadId ?? parsed.data?.thread_id;
  if (!threadId || (parsed.data?.thread_id && parsed.data.thread_id !== threadId)) {
    throw new DispatchError("请从本地 Codex 聊天的右侧面板启动 Herdr。");
  }

  const child = spawn(await codexExecutable(), ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"], signal, timeout: 6500,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.once("error", () => lines.close());
  child.stdin.once("error", () => lines.close());
  const send = (request: object) => { child.stdin.write(JSON.stringify(request) + "\n"); };

  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "herdr_launcher", version: "1.0" } } });
    for await (const line of lines) {
      const message: unknown = JSON.parse(line);
      const reply = rpcReply.safeParse(message);
      if (!reply.success) continue;
      if (reply.data.id === 1) {
        if (!reply.data.result) break;
        send({ method: "initialized" });
        send({ id: 2, method: "thread/read", params: { threadId, includeTurns: false } });
      }
      if (reply.data.id === 2) {
        const loaded = readResult.safeParse(message);
        if (loaded.success && loaded.data.result.thread.id === threadId) {
          return { threadId, cwd: loaded.data.result.thread.cwd };
        }
        break;
      }
    }
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
  throw new DispatchError("读取当前本地聊天的工作目录失败。请从本地聊天重新打开 Herdr 面板。");
}
