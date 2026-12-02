import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { env } from "node:process";
import { WebSocket, WebSocketServer } from "ws";

const [session, herdr, cwd, endpoint] = process.argv.slice(2);
if (!session || !/^codex-[a-f0-9-]+$/u.test(session) || !herdr?.startsWith("/") || !cwd || !endpoint) {
  throw new TypeError("A Herdr session, executable, working directory, and endpoint file are required");
}
const directory = realpathSync(cwd);
const { default: pty } = await import(new URL("./vendor/node-pty/lib/index.js", import.meta.url).href);
const script = await readFile(new URL("./terminal.js", import.meta.url));
const styles = await readFile(new URL("./xterm.css", import.meta.url));
const path = "/tui/" + randomBytes(18).toString("hex");
const escapedDirectory = directory.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Herdr TUI</title><link rel="stylesheet" href="${path}/xterm.css"><style>
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{display:grid;grid-template-rows:auto minmax(0,1fr);background:#14171b;color:#eff3f6;font:13px/1.35 system-ui,sans-serif}
header{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:3px 12px;padding:9px 12px;border-bottom:1px solid #343b44}
h1{font-size:14px;margin:0;font-weight:650}#status{color:#a7d8ba}#cwd{grid-column:1/-1;color:#b0bac5;overflow-wrap:anywhere}
#terminal{padding:5px 8px 0;min-height:0;min-width:0;overflow:hidden}
</style></head><body><header><h1>Herdr TUI</h1><span id="status" role="status">连接中</span><span id="cwd">${escapedDirectory}</span></header>
<main id="terminal" aria-label="Herdr 终端"></main><script src="${path}/terminal.js"></script></body></html>`;

function respond(res, type, body) {
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY" });
  res.end(body);
}
const server = createServer((request, response) => {
  if (request.method === "GET") {
    if (request.url === path) return respond(response, "text/html; charset=utf-8", html);
    if (request.url === path + "/terminal.js") return respond(response, "text/javascript; charset=utf-8", script);
    if (request.url === path + "/xterm.css") return respond(response, "text/css; charset=utf-8", styles);
  }
  response.writeHead(404).end();
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 64000 });
server.on("upgrade", (request, socket, head) => {
  const origin = "http://127.0.0.1:" + server.address().port;
  if (request.url !== path + "/pty" || request.headers.origin !== origin ||
    request.headers.host !== origin.slice(7)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws));
});
wss.on("connection", ws => {
  const shellEnv = Object.fromEntries(
    ["HOME", "LOGNAME", "USER", "PATH", "SHELL", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK"]
      .flatMap(name => env[name] === undefined ? [] : [[name, env[name]]]),
  );
  let terminal;
  try {
    terminal = pty.spawn(herdr, ["--session", session], {
      name: "xterm-256color", cols: 120, rows: 36, cwd: directory,
      env: { ...shellEnv, TERM: "xterm-256color", COLORTERM: "truecolor" },
    });
  } catch (error) {
    ws.close(1011, "Could not start Herdr");
    console.error(error);
    return;
  }
  let exited = false;
  terminal.onData(data => { if (ws.readyState === WebSocket.OPEN) ws.send(data); });
  terminal.onExit(() => { exited = true; ws.close(); });
  ws.on("close", () => { if (!exited) terminal.kill("SIGHUP"); });
  ws.on("error", error => { console.error("Herdr terminal connection:", error.message); });
  ws.on("message", raw => {
    let frame;
    try { frame = JSON.parse(raw.toString()); }
    catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
    if (exited || typeof frame !== "object" || frame === null) return;
    if (frame.type === "input" && typeof frame.data === "string") terminal.write(frame.data);
    if (frame.type === "resize" && Number.isInteger(frame.cols) && Number.isInteger(frame.rows)) {
      terminal.resize(Math.max(2, Math.min(320, frame.cols)), Math.max(2, Math.min(200, frame.rows)));
    }
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port + path;
const staged = endpoint + "." + process.pid + ".tmp";
await writeFile(staged, JSON.stringify({ cwd: directory, url }), { mode: 0o600, flag: "wx" });
await rename(staged, endpoint);
