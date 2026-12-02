import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

const container = document.getElementById("terminal");
const status = document.getElementById("status");
const terminal = new Terminal({
  theme: { background: "#14171b", foreground: "#eff3f6", cursor: "#93e7b8" },
  fontFamily: 'Menlo, Monaco, "PingFang SC", monospace',
  fontSize: 13,
  lineHeight: 1.12,
  allowTransparency: false,
  screenReaderMode: true,
  scrollback: 4000,
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(container);
fit.fit();
const socket = new WebSocket("ws://" + location.host + location.pathname + "/pty");
const send = value => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};
function resize() {
  if (!container.clientWidth || !container.clientHeight) return;
  fit.fit();
  send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
}
socket.addEventListener("open", () => {
  status.textContent = "已连接";
  resize();
  terminal.focus();
});
socket.addEventListener("message", event => {
  if (typeof event.data === "string") terminal.write(event.data);
});
socket.addEventListener("close", () => {
  status.textContent = "已断开";
  terminal.writeln("\r\n[连接已关闭。刷新页面可重新接入。]");
});
socket.addEventListener("error", () => { status.textContent = "连接失败"; });
terminal.onData(data => send({ type: "input", data }));
new ResizeObserver(resize).observe(container);
