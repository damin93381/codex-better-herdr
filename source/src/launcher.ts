import { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const status = document.getElementById("status");
const cwd = document.getElementById("cwd");
if (!status || !cwd) throw new Error("Herdr terminal controls are missing");

const app = new App({ name: "Herdr TUI", version: "1.0" }, {}, { autoResize: false });
const initial = z.object({ channel: z.uuid(), cwd: z.string() });
const exchange = z.object({ output: z.string(), connected: z.boolean() });

class TerminalSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  private channel: string | undefined;
  private frames: string[] = [];
  private running = false;
  private timer: number | undefined;

  start(channel: string): void {
    if (this.channel === channel) return;
    this.close();
    this.channel = channel;
    this.readyState = WebSocket.CONNECTING;
    this.schedule(0);
  }

  send(frame: string): void {
    this.frames.push(frame);
    this.schedule(0);
  }

  close(): void {
    this.channel = undefined;
    this.readyState = WebSocket.CLOSED;
    this.frames = [];
    clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    if (this.running || !this.channel) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.read(), delay);
  }

  private async read(): Promise<void> {
    const channel = this.channel;
    if (!channel) return;
    this.running = true;
    let delay = 1200;
    try {
      const result = await app.callServerTool({ name: "herdr_terminal_exchange", arguments: {
        channel, frames: this.frames.splice(0, 32),
      } });
      if (this.channel !== channel) return;
      if (result.isError) throw new Error("Herdr terminal exchange failed");
      const { connected, output } = exchange.parse(result.structuredContent);
      if (connected && this.readyState === WebSocket.CONNECTING) {
        this.readyState = WebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
      }
      if (output) this.dispatchEvent(new MessageEvent("message", { data: output }));
      if (!connected) {
        this.close();
        this.dispatchEvent(new Event("close"));
      }
      if (output) delay = 100;
    } catch {
      if (this.channel !== channel) return;
      this.close();
      this.dispatchEvent(new Event("error"));
    } finally {
      this.running = false;
      this.schedule(this.frames.length ? 0 : delay);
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
    status.textContent = "Herdr 未返回终端连接。";
    return;
  }
  cwd.textContent = data.data.cwd;
  socket.start(data.data.channel);
};
void app.connect().catch(() => { status.textContent = "无法连接 Codex。"; });
