import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { DispatchError } from "./model.js";
import { agentList, command, herdr, HerdrCommandError, resolveChatScope } from "./tui-link.js";
import { terminalView } from "./terminal-view.js";

const agentName = "codex-chat";
const agyInputSettings = JSON.stringify({ useTerminalCursor: true });
const paneSchema = z.object({ pane_id: z.string(), tab_id: z.string(), cwd: z.string().nullable(), focused: z.boolean() });
const paneList = z.object({ result: z.object({ panes: z.array(paneSchema) }) });
const workspaceCreated = z.object({ result: z.object({ root_pane: paneSchema }) });
const splitCreated = z.object({ result: z.object({ pane: paneSchema }) });
const paneZoom = z.object({ result: z.object({ zoom: z.object({ zoomed: z.boolean(), focused_pane_id: z.string().nullable() }) }) });
export const openChatResult = z.object({
  cwd: z.string(), threadId: z.uuid(), session: z.string(), paneId: z.string(),
  visiblePaneId: z.string(), state: z.enum(["opened", "focused", "reused"]), agentStatus: z.string(), url: z.url(),
});
type Chat = Awaited<ReturnType<typeof resolveChatScope>>;
type OpenChat = Readonly<z.infer<typeof openChatResult>>;
type Agent = Readonly<z.infer<typeof agentList>["result"]["agents"][number]>;
const openings = new Map<string, Promise<OpenChat>>();

async function listPanes(session: string) {
  return paneList.parse(JSON.parse(await command(session, ["pane", "list"]))).result.panes;
}

async function ensureSession({ session, cwd }: Chat) {
  try {
    return await listPanes(session);
  } catch (error) {
    if (!(error instanceof HerdrCommandError) || error.code !== "server_not_running") throw error;
  }
  const child = spawn(herdr, ["--session", session, "server"], { cwd, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      return await listPanes(session);
    } catch (error) {
      if (!(error instanceof HerdrCommandError) || error.code !== "server_not_running") throw error;
      await delay(120);
    }
  }
  throw new DispatchError("Herdr 会话启动超时。请检查 Herdr 是否可用。");
}

const shellPath = process.env["PATH"] ?? "/usr/bin:/bin";

async function executableDirectory(name: string, fallback: readonly string[]): Promise<string | undefined> {
  const directories = shellPath.split(delimiter).filter(isAbsolute);
  const candidates = [...directories.map(directory => join(directory, name)), ...fallback];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return dirname(candidate);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || !["ENOENT", "EACCES", "ENOTDIR"].includes(String(error.code))) throw error;
    }
  }
  return undefined;
}

export async function codexExecutable(): Promise<string> {
  const directory = await executableDirectory("codex", [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  ]);
  if (!directory) throw new DispatchError("找不到 Codex CLI。请检查 Codex 桌面端或本机 CLI 安装。");
  return join(directory, "codex");
}

async function codexEnvironment(): Promise<readonly string[]> {
  const directory = dirname(await codexExecutable());
  const codexHome = process.env["CODEX_HOME"];
  return ["--env", `PATH=${directory}${delimiter}${shellPath}`,
    ...(codexHome ? ["--env", `CODEX_HOME=${codexHome}`] : [])];
}

async function listAgents(session: string) {
  return agentList.parse(JSON.parse(await command(session, ["agent", "list"]))).result.agents;
}

async function startAgent(session: string, paneId: string, kind: "agy" | "codex", name: string,
  agentArgs: readonly string[]): Promise<void> {
  const args = ["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", "18000", "--", ...agentArgs];
  for (let attempt = 0; ; attempt++) {
    try {
      await command(session, args, 21000);
      return;
    } catch (error) {
      if (!(error instanceof HerdrCommandError)) throw error;
      if (error.code === "agent_not_ready" || error.code === "timeout") return;
      if (error.code !== "agent_pane_busy" || attempt >= 14) throw error;
      await delay(120);
    }
  }
}

async function showChat(chat: Chat, codex: Agent, created: boolean, agyPaneId?: string): Promise<OpenChat> {
  const paneId = codex.pane_id;
  const base = { ...chat, paneId, agentStatus: codex.agent_status };
  if (agyPaneId) {
    const output = await command(chat.session, ["pane", "zoom", "--pane", agyPaneId, "--on"]);
    const { zoomed, focused_pane_id } = paneZoom.parse(JSON.parse(output)).result.zoom;
    if (zoomed && focused_pane_id === agyPaneId) {
      return { ...base, visiblePaneId: agyPaneId, state: created ? "opened" : "reused", url: await terminalView(chat) };
    }
  }
  await command(chat.session, ["agent", "focus", paneId]);
  return { ...base, visiblePaneId: paneId, state: created ? "opened" : "focused", url: await terminalView(chat) };
}

async function openChat(chat: Chat): Promise<OpenChat> {
  const { cwd, threadId, session } = chat;
  const panes = await ensureSession(chat);
  const agents = await listAgents(session);
  const matching = panes.filter(pane => pane.cwd === cwd);
  const agyPanes = matching.filter(pane => agents.some(agent => agent.agent === "agy" && agent.pane_id === pane.pane_id));
  const existing = agents.find(agent => agent.agent === "codex" && agent.cwd === cwd &&
    (agent.agent_session_id ? agent.agent_session_id === threadId : agent.name === agentName));
  if (existing) {
    const tab = matching.find(pane => pane.pane_id === existing.pane_id)?.tab_id;
    return showChat(chat, existing, false, agyPanes.find(pane => pane.tab_id === tab)?.pane_id);
  }

  const environment = await codexEnvironment();
  let agyPane = agyPanes.find(pane => pane.focused) ?? agyPanes[0];
  if (!agyPane) {
    const agyDirectory = await executableDirectory("agy", ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"]);
    if (agyDirectory) {
      const output = await command(session, ["workspace", "create", "--cwd", cwd, "--label", "Codex + agy",
        "--no-focus", "--env", `PATH=${agyDirectory}${delimiter}${shellPath}`]);
      agyPane = workspaceCreated.parse(JSON.parse(output)).result.root_pane;
      await startAgent(session, agyPane.pane_id, "agy", "agy-" + agyPane.pane_id.replace(":", "-"),
        ["--settings=" + agyInputSettings]);
    }
  }
  const anchor = agyPane ?? matching.find(pane => pane.focused) ?? matching[0];
  let createdPane: z.infer<typeof paneSchema>;
  if (anchor) {
    const output = await command(session, ["pane", "split", anchor.pane_id, "--direction", "down",
      "--ratio", "0.9", "--cwd", cwd, "--no-focus", ...environment]);
    createdPane = splitCreated.parse(JSON.parse(output)).result.pane;
  } else {
    const output = await command(session, ["workspace", "create", "--cwd", cwd, "--label", "Codex", "--no-focus", ...environment]);
    createdPane = workspaceCreated.parse(JSON.parse(output)).result.root_pane;
  }

  await startAgent(session, createdPane.pane_id, "codex", agentName, ["resume", "--no-daemon", "--cd", cwd, threadId]);
  const started = (await listAgents(session)).find(agent => agent.pane_id === createdPane.pane_id && agent.agent === "codex");
  if (!started) throw new DispatchError("Codex CLI 没有打开该聊天。请检查同一 Herdr 会话中新建窗格的启动信息。");
  return showChat(chat, started, true, agyPane?.pane_id);
}

export async function tuiOpenChat(scope: Readonly<Pick<Chat, "cwd" | "threadId">>): Promise<OpenChat> {
  const chat = await resolveChatScope(scope);
  const pending = openings.get(chat.threadId);
  if (pending) return pending;
  const launch = openChat(chat);
  openings.set(chat.threadId, launch);
  try {
    return await launch;
  } finally {
    openings.delete(chat.threadId);
  }
}
