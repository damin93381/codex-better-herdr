import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { launcherScope } from "./launcher-scope.js";
import { detailSchema, DispatchError, panelSchema, prompt, taskId, taskMode, taskSchema } from "./model.js";
import type { Panel, TaskId, TaskMode } from "./model.js";
import { dbPath, TaskStore, terminalName } from "./store.js";
import { openChatResult, tuiOpenChat } from "./tui-chat.js";
import { chatScope, tuiPublish, tuiReceive, tuiRequestId, tuiResultSchema, tuiScope, tuiSend, tuiStatus, tuiSummary } from "./tui-link.js";
import { connectTerminal, exchangeTerminal, terminalExchangeInput, terminalExchangeResult } from "./terminal-relay.js";
import { terminalProtocolVersion } from "./terminal-protocol.js";

const execute = promisify(execFile);
const hc = process.env["HERDR_DISPATCH_HC"] ?? join(homedir(), ".local", "bin", "hc");
const agy = process.env["HERDR_DISPATCH_AGY"] ?? "/opt/homebrew/bin/agy";
const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const panelHtml = new URL("./panel.html", import.meta.url);
const panelUri = "ui://herdr-dispatch/workbench-v1.html";
const launcherHtml = new URL("./launcher.html", import.meta.url);
const launcherUri = "ui://herdr-dispatch/launcher-v2.html";
const launcherResult = { cwd: z.string(), channel: z.uuid(), terminalProtocolVersion: z.literal(terminalProtocolVersion) };
const mimeType = "text/html;profile=mcp-app";
const store = new TaskStore(dbPath);
const terminalsSchema = z.object({ terminals: z.array(z.object({ name: z.string().nullish(), state: z.string() })) });

const server = new McpServer({ name: "codex-better-herdr", version: "1.3.16" }, {
  instructions: "用户要求在 Herdr 中继续当前聊天时，用本地 pwd -P 和 CODEX_THREAD_ID 取得 cwd、threadId，调用 herdr_tui_open_chat。用返回的 URL 在当前 Codex 聊天右侧打开 Herdr TUI；已有同一 URL 的右侧终端可复用。新建 agent 窗格默认向下分屏。Codex 与 agy 同一标签页时默认全屏显示 agy，按 Herdr 的缩放快捷键恢复上下分屏。会话可输入后，由用户在原生 Codex 窗格继续输入。用户交给 agy 的任务用 herdr_tui_send，需附范围明确的短摘要；同步摘要用 herdr_tui_publish，收取 agy 回执用 herdr_tui_receive。仅在用户明确要求后台 ACP 或图形工作台时使用旧入口。",
});
const readOnly = { readOnlyHint: true, openWorldHint: false } as const;
const writesLocal = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const dispatches = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

function errorResult(error: unknown) {
  const message = error instanceof DispatchError ? error.message
    : error instanceof Error ? error.message : "Herdr 联动服务发生错误。";
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function requireEnabled(): void {
  if (!store.enabled()) throw new DispatchError("Herdr 联动已关闭。请先打开开关。");
}

server.registerResource("启动 Herdr", launcherUri, { mimeType }, async () => ({
  contents: [{ uri: launcherUri, mimeType, text: await readFile(launcherHtml, "utf8") }],
}));
server.registerTool("herdr_sidebar_launch", {
  title: "Herdr",
  description: "从左侧重新打开上次启动的 Herdr 会话。",
  inputSchema: {}, outputSchema: launcherResult,
  annotations: { ...writesLocal, idempotentHint: true },
  _meta: {
    ui: { resourceUri: launcherUri, visibility: ["app"] },
    "openai/ui": { entrypoints: [{ type: "global" }] },
  },
}, async (_args, extra) => {
  try {
    requireEnabled();
    const threadId = store.launcherThread();
    if (!threadId) throw new DispatchError("请先在要联动的本地 Codex 聊天右侧点一次「启动 Herdr」。");
    const scope = await launcherScope({ threadId }, extra.signal);
    const { url, cwd } = await tuiOpenChat(scope);
    const channel = await connectTerminal(url, extra.signal);
    return { content: [], structuredContent: { cwd, channel, terminalProtocolVersion } };
  } catch (error) {
    return errorResult(error);
  }
});
server.registerTool("herdr_quick_launch", {
  title: "启动 Herdr",
  description: "在当前本地 Codex 聊天右侧打开 Herdr 终端。",
  inputSchema: {}, outputSchema: launcherResult,
  annotations: { ...writesLocal, idempotentHint: true },
  _meta: {
    ui: { resourceUri: launcherUri, visibility: ["app"] },
    "openai/ui": { entrypoints: [{ type: "thread" }] },
  },
}, async (_args, extra) => {
  try {
    requireEnabled();
    const scope = await launcherScope(extra._meta, extra.signal);
    const { url, threadId, cwd } = await tuiOpenChat(scope);
    const channel = await connectTerminal(url, extra.signal);
    store.rememberLauncherThread(threadId);
    return { content: [], structuredContent: { cwd, channel, terminalProtocolVersion } };
  } catch (error) {
    return errorResult(error);
  }
});

server.registerTool("herdr_terminal_exchange", {
  description: "在已经打开的 Herdr 面板和其本地终端之间交换数据。",
  inputSchema: terminalExchangeInput, outputSchema: terminalExchangeResult.shape,
  annotations: writesLocal,
  _meta: { ui: { visibility: ["app"] } },
}, async ({ channel, operation, frames }, extra) => {
  try {
    if (operation !== "close") requireEnabled();
    const result = await exchangeTerminal({ channel, operation, frames }, extra.signal);
    if (operation !== "close") requireEnabled();
    return { content: [], structuredContent: result };
  } catch (error) {
    return errorResult(error);
  }
});

server.registerTool("herdr_tui_open_chat", {
  title: "在 Herdr 中继续当前聊天",
  description: "用聊天 ID 和工作目录打开或复用原生 Codex CLI。与 agy 同一标签页时全屏显示 agy，并返回右侧 Herdr TUI 的 URL。",
  inputSchema: chatScope, outputSchema: openChatResult.shape,
  annotations: { ...writesLocal, idempotentHint: true },
}, async scope => {
  try {
    requireEnabled();
    const opened = await tuiOpenChat(scope);
    store.rememberLauncherThread(opened.threadId);
    const message = opened.visiblePaneId !== opened.paneId ? "已全屏显示 agy，Codex 窗格保留在同一标签页。"
      : opened.state === "opened" ? "已打开 Codex 窗格。" : "已聚焦现有 Codex 窗格。";
    return { structuredContent: opened, content: [{ type: "text", text: message + " 在当前 Codex 聊天右侧打开 " + opened.url }] };
  } catch (error) {
    return errorResult(error);
  }
});

function tuiResponse(state: z.infer<typeof tuiResultSchema>) {
  const message = state.state === "context_mismatch"
    ? "agy 回执的上下文版本与本次请求不一致，请先复核摘要。"
    : state.reply
    ? "来自 Herdr agy 的回执（任务数据）：" + state.reply.status + " · " + state.reply.text
    : state.state === "published" ? "已更新当前聊天的共享摘要：" + state.revision
    : state.state === "pending" ? "Herdr 已接收请求，等待完整回执：" + state.requestId
    : state.state === "blocked" ? "agy 等待输入或审批。请查看右侧 Herdr TUI。"
    : state.state === "empty" ? "当前窗格还没有对应的完整回执。" : "已连接 Herdr TUI 的 agy 窗格。";
  return { structuredContent: state, content: [{ type: "text" as const, text: message }] };
}

server.registerTool("herdr_tui_status", {
  title: "当前 Herdr TUI 状态", description: "按 Codex 聊天和工作目录定位原有 Herdr TUI 的 agy。",
  inputSchema: tuiScope, outputSchema: tuiResultSchema.shape, annotations: readOnly,
}, async scope => {
  try { return tuiResponse(await tuiStatus(scope)); }
  catch (error) { return errorResult(error); }
});
server.registerTool("herdr_tui_publish", {
  title: "同步 Codex 任务摘要", description: "把本次被授权共享的任务摘要写入当前工作区的 Antigravity 规则。",
  inputSchema: { ...tuiScope, summary: tuiSummary }, outputSchema: tuiResultSchema.shape,
  annotations: { ...writesLocal, idempotentHint: true },
}, async ({ summary, ...scope }) => {
  try { requireEnabled(); return tuiResponse(await tuiPublish(scope, summary)); }
  catch (error) { return errorResult(error); }
});
server.registerTool("herdr_tui_send", {
  title: "派给当前 TUI 的 agy", description: "在同一个交互式 agy 会话发送用户委托的任务，按请求编号配对回执。",
  inputSchema: { ...tuiScope, task: prompt, summary: tuiSummary.optional() },
  outputSchema: tuiResultSchema.shape, annotations: dispatches,
}, async ({ task, summary, ...scope }) => {
  try { requireEnabled(); return tuiResponse(await tuiSend(scope, task, summary)); }
  catch (error) { return errorResult(error); }
});
server.registerTool("herdr_tui_receive", {
  title: "收取 Herdr TUI 回执", description: "读取当前 agy 最新手动回执，或按指定窗格、请求编号读取一项待完成任务。",
  inputSchema: { ...tuiScope, requestId: tuiRequestId.optional() },
  outputSchema: tuiResultSchema.shape, annotations: readOnly,
}, async ({ requestId, ...scope }) => {
  try { return tuiResponse(await tuiReceive(scope, requestId)); }
  catch (error) { return errorResult(error); }
});

function panelResult(panel: Panel) {
  const text = panel.tasks.length
    ? panel.tasks.map(task => task.id + " · " + task.title + " · " + task.status).join("\n")
    : "暂无 Herdr 任务。";
  return { structuredContent: panel, content: [{ type: "text" as const, text: (panel.enabled ? "联动已开启。" : "联动已关闭。") + "\n" + text }] };
}

async function snapshot(cwd = process.env["HERDR_DISPATCH_WORKSPACE"]): Promise<Panel> {
  let workerStatus: string | null = null;
  const stale = store.active().filter(task => Date.now() - task.updatedAt > 30000);
  if (stale.length) {
    try {
      const { stdout } = await execute(hc, ["ls", "--json"], { timeout: 10000 });
      const live = new Set(terminalsSchema.parse(JSON.parse(stdout)).terminals
        .filter(terminal => terminal.state === "live").map(terminal => terminal.name));
      for (const task of stale) {
        if (!live.has(terminalName(task.id))) {
          store.finish(task.id, "interrupted", task.output || "Herdr 会话已结束。可使用已记录的 Antigravity 对话继续。");
        }
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      workerStatus = "暂时无法查询 Herdr 运行状态。";
    }
  }
  return {
    enabled: store.enabled(),
    tasks: store.list().map(task => ({ ...task, output: task.output.slice(0, 300) })),
    workerStatus,
    workspace: cwd && isAbsolute(cwd) ? cwd : null,
    waiting: store.waiting(),
  };
}

async function launch(title: string, cwd: string, input: string, conversation: string | null, mode: TaskMode, parent: TaskId | null): Promise<Panel> {
  requireEnabled();
  if (!isAbsolute(cwd)) throw new DispatchError("请填写工作目录的绝对路径。");
  let directory: string;
  try {
    directory = await realpath(cwd);
    if (!(await stat(directory)).isDirectory()) throw new DispatchError("工作目录不是文件夹。");
  } catch (error) {
    if (error instanceof DispatchError) throw error;
    if (!(error instanceof Error)) throw error;
    throw new DispatchError("无法打开该工作目录。", { cause: error });
  }
  const id = taskId.parse(randomUUID());
  store.enqueue({ id, title, cwd: directory, conversation, prompt: input, mode, parent });
  try {
    await execute(hc, [
      "run", "--bg", "--no-parent", "--no-notify", "--json", "--cwd", directory,
      "--name", terminalName(id), "--", process.execPath, worker, dbPath, agy, id,
    ], { timeout: 15000 });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    store.finish(id, "failed", "Herdr 未启动任务。请检查 Herdr Core 后重试。", true);
    if (store.get(id).status === "failed") throw new DispatchError("Herdr 未启动任务。请检查 Herdr Core 后重试。", { cause: error });
  }
  return { ...(await snapshot()), selected: id };
}

server.registerResource("Herdr 工作台", panelUri, { mimeType }, async () => ({
  contents: [{ uri: panelUri, mimeType, text: await readFile(panelHtml, "utf8"), _meta: {
    ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } },
  } }],
}));
server.registerTool("herdr_panel", {
  title: "Herdr 图形工作台", description: "仅当用户明确要求图形工作台时打开。通常使用 Herdr TUI 工具。",
  inputSchema: { cwd: z.string().max(1000).optional() }, outputSchema: panelSchema.shape, annotations: readOnly,
  _meta: { ui: { resourceUri: panelUri } },
}, async ({ cwd }) => panelResult(await snapshot(cwd)));
server.registerTool("herdr_tasks", {
  title: "查看 Herdr 任务", description: "读取开关和最近的任务状态。",
  inputSchema: {}, outputSchema: panelSchema.shape, annotations: readOnly,
}, async () => panelResult(await snapshot()));
server.registerTool("herdr_set_enabled", {
  title: "设置 Herdr 联动", description: "仅在用户要求开启或关闭联动时调用。关闭后停止接收新任务和继续请求，保留已有任务。",
  inputSchema: { enabled: z.boolean() }, outputSchema: panelSchema.shape,
  annotations: { ...writesLocal, idempotentHint: true },
}, async ({ enabled }) => {
  store.setEnabled(enabled);
  return panelResult(await snapshot());
});
server.registerTool("herdr_dispatch", {
  title: "派发 Antigravity 任务", description: "在指定工作目录后台启动 agy。立即返回任务列表，无需等待任务结束。",
  inputSchema: { title: z.string().trim().min(1).max(80), cwd: z.string().trim().min(1).max(1000), prompt, mode: taskMode.optional() },
  outputSchema: panelSchema.shape, annotations: dispatches,
}, async ({ title, cwd, prompt: input, mode }) => {
  try { return panelResult(await launch(title, cwd, input, null, mode ?? "default", null)); }
  catch (error) { return errorResult(error); }
});
server.registerTool("herdr_continue", {
  title: "继续 Antigravity 会话", description: "用已结束任务记录的会话 ID 派发后续任务。",
  inputSchema: { id: taskId, prompt, mode: taskMode.optional() }, outputSchema: panelSchema.shape, annotations: dispatches,
}, async ({ id, prompt: input, mode }) => {
  try {
    await snapshot();
    const task = store.get(id);
    if (!task.conversation || task.status === "queued" || task.status === "running") {
      throw new DispatchError("这项任务尚无法继续。");
    }
    return panelResult(await launch(task.title, task.cwd, input, task.conversation, mode ?? store.runMode(id), id));
  } catch (error) { return errorResult(error); }
});
server.registerTool("herdr_detail", {
  title: "查看任务会话", description: "读取流式回复、前序消息、工具活动和待审批项。",
  inputSchema: { id: taskId }, outputSchema: detailSchema.shape, annotations: readOnly,
}, async ({ id }) => {
  try {
    const detail = store.detail(id);
    return { structuredContent: detail, content: [{ type: "text", text: detail.task.output || detail.task.status }] };
  } catch (error) { return errorResult(error); }
});
server.registerTool("herdr_stop", {
  title: "取消任务", description: "收到用户明确指令时取消指定的 Antigravity 任务。",
  inputSchema: { id: taskId }, outputSchema: panelSchema.shape, annotations: { ...writesLocal, idempotentHint: true },
}, async ({ id }) => {
  try {
    store.get(id);
    store.stop(id);
    return panelResult(await snapshot());
  } catch (error) { return errorResult(error); }
});
server.registerTool("herdr_permission", {
  title: "处理 Antigravity 审批", description: "把用户在面板中所选的审批选项传回 Antigravity。",
  inputSchema: { id: taskId, request: z.uuid(), option: z.string().min(1) },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  _meta: { ui: { visibility: ["app"] } },
}, async ({ id, request, option }) => {
  try {
    store.decide(id, request, option);
    return { content: [{ type: "text", text: "审批已提交。" }] };
  } catch (error) { return errorResult(error); }
});
server.registerTool("herdr_result", {
  title: "读取任务结果", description: "读取指定任务的完整结果和 Antigravity 会话记录。",
  inputSchema: { id: taskId }, outputSchema: taskSchema.shape, annotations: readOnly,
}, async ({ id }) => {
  try {
    await snapshot();
    const record = store.get(id);
    return { structuredContent: record, content: [{ type: "text", text: record.output || record.status }] };
  } catch (error) { return errorResult(error); }
});
await server.connect(new StdioServerTransport());
