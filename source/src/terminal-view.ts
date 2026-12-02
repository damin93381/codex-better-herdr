import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DispatchError } from "./model.js";
import { dbPath } from "./store.js";
import { herdr } from "./tui-link.js";

const host = fileURLToPath(new URL("./terminal-host.mjs", import.meta.url));
const endpointSchema = z.object({
  cwd: z.string(),
  url: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/tui\/[a-f0-9]{36}$/u),
  clientHash: z.string(),
});

async function activeEndpoint(file: string, cwd: string, clientHash: string): Promise<string | undefined> {
  let saved: string;
  try {
    saved = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = endpointSchema.safeParse(JSON.parse(saved));
  if (!parsed.success || parsed.data.cwd !== cwd || parsed.data.clientHash !== clientHash) return undefined;
  const url = parsed.data.url;
  const ready = await new Promise<boolean>(resolve => {
    get(url, { signal: AbortSignal.timeout(500) }, response => {
      response.resume();
      resolve(response.statusCode === 200);
    }).once("error", () => resolve(false));
  });
  return ready ? url : undefined;
}

export async function terminalView({ session, cwd, threadId }: {
  readonly session: string; readonly cwd: string; readonly threadId: string;
}): Promise<string> {
  const directory = join(dirname(dbPath), "tui-views");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const endpoint = join(directory, threadId + ".json");
  const bundle = await readFile(new URL("./terminal.js", import.meta.url));
  const clientHash = createHash("sha256").update(bundle).digest("hex");
  const existing = await activeEndpoint(endpoint, cwd, clientHash);
  if (existing) return existing;

  const child = spawn(process.execPath, [host, session, herdr, cwd, endpoint], { cwd, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  for (let attempt = 0; attempt < 60; attempt++) {
    const url = await activeEndpoint(endpoint, cwd, clientHash);
    if (url) return url;
    if (child.exitCode !== null) break;
    await delay(100);
  }
  throw new DispatchError("Herdr 窗格已就绪，但右侧终端服务启动失败。可用 herdr --session " + session + " 连接。");
}
