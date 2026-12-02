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
  screenReaderMode: false,
  scrollback: 4000,
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open(container);
fit.fit();
const textarea = terminal.textarea;
textarea.setAttribute("aria-label", "Herdr 终端输入");
textarea.removeAttribute("aria-multiline");
textarea.inputMode = "text";
let composing = false;
let pendingCommit;
function flushText() {
  const text = textarea.value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ");
  textarea.value = "";
  if (text) terminal.input(text, true);
}
// Let macOS handle printable keys in the terminal's own editable element.
terminal.attachCustomKeyEventHandler(event => {
  if (composing || event.isComposing || event.key === "Process" || event.key === "Dead" || event.keyCode === 229) return false;
  if (event.key === "Enter" && pendingCommit !== undefined) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return true;
  // Accessibility dictation can put a whole phrase in key, but one character in keyCode.
  const characterCode = event.keyCode === 32 || (event.keyCode >= 48 && event.keyCode <= 90) ||
    (event.keyCode >= 186 && event.keyCode <= 222) || (event.type === "keypress" && event.charCode >= 32);
  return !characterCode && Array.from(event.key).length !== 1;
});
container.addEventListener("compositionstart", event => {
  if (event.target !== textarea) return;
  event.stopPropagation();
  composing = true;
  textarea.classList.add("native-composing");
}, true);
container.addEventListener("compositionupdate", event => {
  if (event.target === textarea) event.stopPropagation();
}, true);
container.addEventListener("compositionend", event => {
  if (event.target !== textarea) return;
  event.stopPropagation();
  composing = false;
  textarea.classList.remove("native-composing");
  clearTimeout(pendingCommit);
  // Some browsers apply the final textarea change after compositionend.
  pendingCommit = setTimeout(() => {
    pendingCommit = undefined;
    if (!composing) flushText();
  }, 0);
}, true);
container.addEventListener("beforeinput", event => {
  if (event.target !== textarea) return;
  if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") event.preventDefault();
}, true);
container.addEventListener("input", event => {
  if (event.target !== textarea) return;
  event.stopPropagation();
  if (!composing && !event.isComposing && pendingCommit === undefined) flushText();
}, true);
container.addEventListener("blur", event => {
  if (event.target !== textarea || composing || pendingCommit === undefined) return;
  clearTimeout(pendingCommit);
  pendingCommit = undefined;
  flushText();
}, true);
const socket = window.herdrTerminalSocket ?? new WebSocket("ws://" + location.host + location.pathname + "/pty");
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
  if (document.activeElement === document.body) terminal.focus();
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
