import { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { terminalProtocolVersion, terminalToolTimeoutMs } from "./terminal-protocol.js";
import type { TerminalOperation } from "./terminal-protocol.js";

const status = document.getElementById("status");
const cwd = document.getElementById("cwd");
if (!status || !cwd) throw new Error("Herdr terminal controls are missing");

const app = new App({ name: "Herdr TUI", version: "1.0" }, {}, { autoResize: false });
const initial = z.object({ channel: z.uuid(), cwd: z.string(), terminalProtocolVersion: z.literal(terminalProtocolVersion) });
const exchange = z.object({ output: z.string(), connected: z.boolean() });

type TerminalConnection = {
  readonly channel: string;
  readonly abort: AbortController;
  readonly frames: string[];
  writing: boolean;
};

class TerminalSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  private connection: TerminalConnection | undefined;

  start(channel: string): void {
    if (this.connection?.channel === channel) return;
    this.close();
    const connection = { channel, abort: new AbortController(), frames: [], writing: false };
    this.connection = connection;
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
    void this.read(connection);
  }

  send(frame: string): void {
    const connection = this.connection;
    if (!connection) return;
    connection.frames.push(frame);
    if (!connection.writing) void this.write(connection);
  }

  close(): void {
    const connection = this.connection;
    this.connection = undefined;
    this.readyState = WebSocket.CLOSED;
    if (!connection) return;
    connection.abort.abort();
    void app.callServerTool({ name: "herdr_terminal_exchange", arguments: {
      channel: connection.channel, operation: "close",
    } }, { timeout: 2000 }).catch(error => console.debug("Herdr terminal already disconnected", error));
  }

  private async request(connection: TerminalConnection, operation: TerminalOperation, frames?: string[]) {
    const result = await app.callServerTool({ name: "herdr_terminal_exchange", arguments: {
      channel: connection.channel, operation, ...(frames && { frames }),
    } }, { signal: connection.abort.signal, timeout: terminalToolTimeoutMs });
    if (result.isError) throw new Error("Herdr terminal exchange failed");
    return exchange.parse(result.structuredContent);
  }

  private finish(connection: TerminalConnection, event: "close" | "error"): void {
    if (this.connection !== connection) return;
    this.close();
    this.dispatchEvent(new Event(event));
  }

  private async read(connection: TerminalConnection): Promise<void> {
    try {
      while (this.connection === connection) {
        const { connected, output } = await this.request(connection, "read");
        if (this.connection !== connection) return;
        if (output) this.dispatchEvent(new MessageEvent("message", { data: output }));
        if (!connected) this.finish(connection, "close");
      }
    } catch {
      this.finish(connection, "error");
    }
  }

  private async write(connection: TerminalConnection): Promise<void> {
    connection.writing = true;
    try {
      while (this.connection === connection && connection.frames.length) {
        const { connected } = await this.request(connection, "write", connection.frames.splice(0, 32));
        if (!connected) this.finish(connection, "close");
      }
    } catch {
      this.finish(connection, "error");
    } finally {
      connection.writing = false;
    }
  }
}

const socket = new TerminalSocket();
Object.assign(window, { herdrTerminalSocket: socket });
app.onteardown = async () => { socket.close(); return {}; };
app.ontoolresult = result => {
  if (result.isError) {
    status.textContent = result.content?.find(item => item.type === "text")?.text ?? "Herdr 启动失败。";
    return;
  }
  const data = initial.safeParse(result.structuredContent);
  if (!data.success) {
    status.textContent = "Herdr 终端连接信息不完整。请关闭并重新打开面板。";
    return;
  }
  cwd.textContent = data.data.cwd;
  socket.start(data.data.channel);
};
void app.connect().catch(() => { status.textContent = "无法连接 Codex。"; });
