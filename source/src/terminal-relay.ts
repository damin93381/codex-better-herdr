import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import WebSocket from "ws";
import { z } from "zod";
import { DispatchError } from "./model.js";
import { terminalReadWaitMs, terminalToolTimeoutMs } from "./terminal-protocol.js";

const loopbackTerminal = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/tui\/[a-f0-9]{36}$/u;
const frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string() }),
  z.object({ type: z.literal("resize"), cols: z.number().int(), rows: z.number().int() }),
]);
export const terminalExchangeInput = {
  channel: z.uuid(), operation: z.enum(["read", "write", "close"]).optional(),
  frames: z.array(z.string().max(64_000)).max(32).default([]),
};
export const terminalExchangeResult = z.object({ output: z.string(), connected: z.boolean() });

type Connection = {
  readonly socket: WebSocket;
  readonly activity: EventEmitter;
  output: string;
  expiry?: ReturnType<typeof setTimeout>;
};
const channels = new Map<string, Connection>();

function closeTerminal(channel: string, link: Connection): void {
  channels.delete(channel);
  clearTimeout(link.expiry);
  link.socket.close();
  link.activity.emit("change");
}

function expire(channel: string, link: Connection): void {
  clearTimeout(link.expiry);
  link.expiry = setTimeout(() => closeTerminal(channel, link), terminalToolTimeoutMs);
  link.expiry.unref();
}

export async function connectTerminal(url: string, signal: AbortSignal): Promise<string> {
  if (!loopbackTerminal.test(url)) throw new DispatchError("Herdr 终端地址无效。");
  const endpoint = new URL(url);
  const channel = randomUUID();
  const socket = new WebSocket(`ws://${endpoint.host}${endpoint.pathname}/pty`, { origin: endpoint.origin });
  const link: Connection = { socket, activity: new EventEmitter(), output: "" };
  socket.on("error", () => socket.close());
  socket.on("close", () => link.activity.emit("change"));
  socket.on("message", data => {
    const text = data.toString();
    if (link.output.length + text.length > 512_000) socket.close();
    else link.output += text;
    link.activity.emit("change");
  });
  try {
    await once(socket, "open", { signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]) });
  } catch {
    socket.close();
    throw new DispatchError("连接本地 Herdr 终端失败。");
  }
  channels.set(channel, link);
  expire(channel, link);
  return channel;
}

export async function exchangeTerminal({ channel, operation, frames }: {
  readonly channel: string;
  readonly operation: "read" | "write" | "close" | undefined;
  readonly frames: readonly string[];
}, signal: AbortSignal): Promise<z.infer<typeof terminalExchangeResult>> {
  const link = channels.get(channel);
  if (!link) return { output: "", connected: false };
  if (operation === "close") {
    closeTerminal(channel, link);
    return { output: "", connected: false };
  }

  const connected = () => link.socket.readyState === WebSocket.OPEN;
  if (connected()) {
    expire(channel, link);
    const parsed = frames.map(item => JSON.stringify(frame.parse(JSON.parse(item))));
    for (const item of parsed) link.socket.send(item);
  }
  if (operation === "write") return { output: "", connected: connected() };
  if (operation === "read" && connected() && !link.output) {
    const deadline = AbortSignal.timeout(terminalReadWaitMs);
    try {
      await once(link.activity, "change", { signal: AbortSignal.any([signal, deadline]) });
    } catch (error) {
      if (!deadline.aborted || signal.aborted) throw error;
    }
  }

  const output = link.output;
  link.output = "";
  const stillConnected = connected();
  if (!stillConnected) closeTerminal(channel, link);
  return { output, connected: stillConnected };
}
