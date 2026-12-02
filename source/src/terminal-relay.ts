import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { z } from "zod";
import { DispatchError } from "./model.js";

const loopbackTerminal = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/tui\/[a-f0-9]{36}$/u;
const frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string() }),
  z.object({ type: z.literal("resize"), cols: z.number().int(), rows: z.number().int() }),
]);
export const terminalExchangeInput = { channel: z.uuid(), frames: z.array(z.string().max(64_000)).max(32) };
export const terminalExchangeResult = z.object({ output: z.string(), connected: z.boolean() });

type Connection = { socket: WebSocket; output: string; expiry?: ReturnType<typeof setTimeout> };
const channels = new Map<string, Connection>();

function expire(channel: string, link: Connection): void {
  clearTimeout(link.expiry);
  link.expiry = setTimeout(() => {
    channels.delete(channel);
    link.socket.close();
  }, 45_000);
  link.expiry.unref();
}

export async function connectTerminal(url: string, signal: AbortSignal): Promise<string> {
  if (!loopbackTerminal.test(url)) throw new DispatchError("Herdr 终端地址无效。");
  const endpoint = new URL(url);
  const channel = randomUUID();
  const socket = new WebSocket(`ws://${endpoint.host}${endpoint.pathname}/pty`, { origin: endpoint.origin });
  const link: Connection = { socket, output: "" };
  socket.on("error", () => socket.close());
  socket.on("message", data => {
    const text = data.toString();
    if (link.output.length + text.length > 512_000) socket.close();
    else link.output += text;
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

export function exchangeTerminal(channel: string, frames: readonly string[]): z.infer<typeof terminalExchangeResult> {
  const link = channels.get(channel);
  if (!link) return { output: "", connected: false };
  const connected = link.socket.readyState === WebSocket.OPEN;
  if (connected) {
    const parsed = frames.map(item => JSON.stringify(frame.parse(JSON.parse(item))));
    for (const item of parsed) link.socket.send(item);
    expire(channel, link);
  }
  const output = link.output;
  link.output = "";
  if (!connected) {
    clearTimeout(link.expiry);
    channels.delete(channel);
  }
  return { output, connected };
}
