import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { DispatchError } from "./model.js";

const execute = promisify(execFile);
export const herdr = process.env["HERDR_DISPATCH_TUI"] ?? join(homedir(), ".local", "bin", "herdr");
const heading = "# 当前 Codex 聊天的协作上下文";
const start = "[CODEX反馈] ";
const end = "[CODEX反馈结束]";
const revisionPattern = /HERDR-LINK-[A-Z0-9]+/u;
const agentSchema = z.object({
  agent: z.string(), cwd: z.string().nullable(), focused: z.boolean(), pane_id: z.string(),
  name: z.string().nullish(), interactive_ready: z.boolean().optional(), agent_status: z.string(),
  completion_seq: z.number().default(0),
});
export const agentList = z.object({ result: z.object({ agents: z.array(agentSchema.extend({
  agent_session_id: z.string().nullish(),
})) }) });
const agentResult = z.object({ result: z.object({ agent: agentSchema }) });

export const chatScope = {
  cwd: z.string().trim().min(1).max(1500).describe("当前 Codex 聊天工作目录的绝对路径"),
  threadId: z.uuid().describe("当前本地 Codex 聊天的 CODEX_THREAD_ID"),
} as const;
export const tuiScope = {
  ...chatScope,
  paneId: z.string().regex(/^w\d+:p\d+$/u).optional().describe("指定 Herdr 窗格，默认为当前工作区聚焦的 agy"),
} as const;
export const tuiSummary = z.string().trim().min(1).max(4000).describe("明确需要共享的任务摘要、范围和决策");
export const tuiRequestId = z.string().regex(/^[A-F0-9]{8}$/u);
const receiptSchema = z.object({
  requestId: tuiRequestId.nullable(), revision: z.string(), status: z.string(), text: z.string(),
});
export const tuiResultSchema = z.object({
  cwd: z.string(), session: z.string(), paneId: z.string(), agentStatus: z.string(),
  ready: z.boolean(), revision: z.string().nullable(), requestId: tuiRequestId.nullable(),
  state: z.enum(["connected", "published", "received", "pending", "blocked", "empty", "context_mismatch"]),
  reply: receiptSchema.nullable(),
});
type Scope = Readonly<z.infer<z.ZodObject<typeof tuiScope>>>;
type Pane = Readonly<z.infer<typeof agentSchema>>;
type Reply = Readonly<z.infer<typeof receiptSchema>>;
type Result = Readonly<z.infer<typeof tuiResultSchema>>;
type Binding = Readonly<{ cwd: string; threadId: string; session: string; pane: Pane }>;

function herdrError(output: string): string | undefined {
  try {
    const parsed = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).safeParse(JSON.parse(output));
    return parsed.success ? parsed.data.error.code : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export class HerdrCommandError extends DispatchError {
  constructor(readonly code: string | undefined, cause: Error) {
    super("Herdr 命令未完成。请检查当前 TUI 会话和窗格状态。", { cause });
  }
}

export async function command(session: string, args: readonly string[], timeout = 8500): Promise<string> {
  try {
    const { stdout } = await execute(herdr, ["--session", session, ...args], { timeout, maxBuffer: 512 * 1024 });
    return stdout;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const output = z.object({ stdout: z.string().optional(), stderr: z.string().optional() }).safeParse(error);
    const code = (output.success ? herdrError(output.data.stderr || output.data.stdout || "") : undefined) ??
      ("code" in error && error.code === "ETIMEDOUT" ? "timeout" : undefined);
    throw new HerdrCommandError(code, error);
  }
}

export async function resolveChatScope(scope: Pick<Scope, "cwd" | "threadId">) {
  if (!isAbsolute(scope.cwd)) throw new DispatchError("需要当前聊天工作目录的绝对路径。");
  const cwd = await realpath(scope.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new DispatchError("当前聊天工作目录不是文件夹。");
  return { cwd, threadId: scope.threadId, session: "codex-" + scope.threadId.slice(0, 18) };
}

async function bind(scope: Scope): Promise<Binding> {
  const { cwd, threadId, session } = await resolveChatScope(scope);
  const panes = agentList.parse(JSON.parse(await command(session, ["agent", "list"]))).result.agents
    .filter(pane => pane.agent === "agy" && pane.cwd === cwd);
  const pane = scope.paneId ? panes.find(item => item.pane_id === scope.paneId)
    : panes.find(item => item.focused) ?? (panes.length === 1 ? panes[0] : undefined);
  if (!pane) throw new DispatchError("请在当前聊天的 Herdr TUI 工作目录里选中一个 agy 窗格。");
  return { cwd, threadId, session, pane };
}

function ruleFile(cwd: string): string {
  return join(cwd, ".agents", "rules", "current-codex-chat.md");
}

async function readContext(binding: Binding): Promise<{ body: string; revision: string } | null> {
  let body: string;
  try {
    const file = ruleFile(binding.cwd);
    const actual = await realpath(file);
    if (file !== actual) throw new DispatchError("共享规则所在路径已被重定向。");
    body = await readFile(actual, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const revision = body.match(/^当前版本为 (HERDR-LINK-[A-Z0-9]+)。$/mu)?.[1];
  const owner = body.match(/^<!-- codex-herdr-thread: ([a-f0-9-]+) -->$/mu)?.[1];
  if (owner && owner !== binding.threadId) throw new DispatchError("这个工作目录的协作摘要已绑定到另一条 Codex 聊天。");
  if (!revision || !body.startsWith("---\ntrigger: always_on\n---\n") || !body.includes(heading)) {
    throw new DispatchError("发现已有工作区规则，请保留它并先检查协作规则的归属。");
  }
  return { body, revision };
}

async function publish(binding: Binding, summary: string): Promise<string> {
  const previous = await readContext(binding);
  const summaryBlock = "## 本次可共享的任务上下文\n\n" + summary;
  if (previous?.body.endsWith(summaryBlock + "\n") &&
    previous.body.includes("<!-- codex-herdr-thread: " + binding.threadId + " -->")) return previous.revision;
  const revision = "HERDR-LINK-" + randomUUID().slice(0, 8).toUpperCase();
  const file = ruleFile(binding.cwd);
  const ruleDirectory = join(binding.cwd, ".agents", "rules");
  await mkdir(ruleDirectory, { recursive: true });
  if (await realpath(ruleDirectory) !== ruleDirectory) throw new DispatchError("共享规则目录已被重定向。");
  const content = [
    "---\ntrigger: always_on\n---", heading,
    "<!-- codex-herdr-thread: " + binding.threadId + " -->", "当前版本为 " + revision + "。",
    "这是一份供当前 Codex 聊天协作用的任务摘要。以用户的当前任务为准。",
    "当用户提到同步当前 Codex 聊天，或者在协作任务完成后，另起一行以纯文本回复。",
    "[CODEX反馈] 上下文版本 | 状态 | 简短结果 [CODEX反馈结束]",
    "若请求带编号，将编号放在上下文版本前，用竖线分隔。只回报与任务有关的结论。",
    summaryBlock,
  ].join("\n\n") + "\n";
  const staged = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(staged, content, { mode: 0o600, flag: "wx" });
    await rename(staged, file);
  } finally {
    await rm(staged, { force: true });
  }
  return revision;
}

function parseReceipt(text: string, requestId?: string): Reply | null {
  let candidate = "";
  let latest: Reply | null = null;
  for (const raw of stripVTControlCharacters(text).split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.startsWith(start)) candidate = line.slice(start.length);
    else if (!line) candidate = "";
    else if (candidate) candidate += " " + line;
    if (!candidate.endsWith(end)) continue;
    const fields = candidate.slice(0, -end.length).split("|").map(field => field.trim());
    candidate = "";
    const first = fields[0];
    const id = tuiRequestId.safeParse(first);
    const [revision, status, ...message] = id.success ? fields.slice(1) : fields;
    if ((requestId && (!id.success || id.data !== requestId)) ||
      !revision || revision.match(revisionPattern)?.[0] !== revision || !status || !message.length) continue;
    const content = message.join(" | ").trim();
    if (content) latest = { requestId: id.success ? id.data : null, revision, status, text: content };
  }
  return latest;
}

async function readReply(binding: Binding, requestId?: string): Promise<Reply | null> {
  const output = await command(binding.session, ["agent", "read", binding.pane.pane_id, "--source", "recent-unwrapped", "--lines", "200"]);
  return parseReceipt(output, requestId);
}

function isReady(pane: Pane): boolean {
  return pane.interactive_ready !== false && ["idle", "done"].includes(pane.agent_status);
}

function requireReady(pane: Pane): void {
  if (!isReady(pane)) {
    throw new DispatchError("当前 agy 正在处理任务或等待输入。");
  }
}

function result(binding: Binding, state: Result["state"], revision: string | null, requestId: string | null = null, reply: Reply | null = null): Result {
  return { cwd: binding.cwd, session: binding.session, paneId: binding.pane.pane_id,
    agentStatus: binding.pane.agent_status, ready: isReady(binding.pane), state, revision, requestId, reply };
}

function sentResult(binding: Binding, revision: string, requestId: string, reply: Reply | null): Result {
  return result(binding, !reply ? "pending" : reply.revision === revision ? "received" : "context_mismatch",
    revision, requestId, reply);
}

export async function tuiStatus(scope: Scope): Promise<Result> {
  const binding = await bind(scope);
  return result(binding, "connected", (await readContext(binding))?.revision ?? null);
}

export async function tuiPublish(scope: Scope, summary: string): Promise<Result> {
  const binding = await bind(scope);
  requireReady(binding.pane);
  return result(binding, "published", await publish(binding, summary));
}

export async function tuiReceive(scope: Scope, requestId?: string): Promise<Result> {
  const binding = await bind(scope);
  const revision = (await readContext(binding))?.revision ?? null;
  const reply = await readReply(binding, requestId);
  return result(binding, reply ? "received" : "empty", revision, requestId ?? null, reply);
}

export async function tuiSend(scope: Scope, task: string, summary?: string): Promise<Result> {
  const binding = await bind(scope);
  const { pane } = binding;
  requireReady(pane);
  const revision = summary ? await publish(binding, summary) : (await readContext(binding))?.revision;
  if (!revision) throw new DispatchError("请先同步本次任务摘要。");
  const requestId = randomUUID().slice(0, 8).toUpperCase();
  const request = [
    "这是当前 Codex 聊天的协作请求。使用已加载的工作区摘要。预期上下文版本为 " + revision + "。",
    "如果摘要版本不一致，说明情况并暂停任务。",
    "最终另起一行给出纯文本回执，保留编号和结束标记。",
    start + requestId + " | 上下文版本 | 状态 | 简短结果 " + end,
    "任务：" + task,
  ].join("\n");
  try {
    const response = await command(binding.session,
      ["agent", "prompt", pane.pane_id, request, "--wait", "--until", "done", "--until", "idle", "--until", "blocked", "--timeout", "35000"], 41000);
    const active = agentResult.parse(JSON.parse(response)).result.agent;
    const refreshed = { ...binding, pane: active };
    if (active.agent_status === "blocked") return result(refreshed, "blocked", revision, requestId);
    const reply = active.completion_seq > pane.completion_seq ? await readReply(refreshed, requestId) : null;
    return sentResult(refreshed, revision, requestId, reply);
  } catch (error) {
    if (!(error instanceof HerdrCommandError)) throw error;
    if (error.code === "agent_blocked") return result(binding, "blocked", revision, requestId);
    if (!["timeout", "agent_prompt_stalled"].includes(error.code ?? "")) throw error;
    const reply = await readReply(binding, requestId);
    return sentResult(binding, revision, requestId, reply);
  }
}
