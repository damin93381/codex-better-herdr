import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { detailSchema, DispatchError, panelSchema, taskMode } from "./model.js";
import type { Detail, Panel, Task, TaskId } from "./model.js";

function required<T extends HTMLElement>(id: string, type: { new(): T }): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new DispatchError("工作台缺少界面元素");
  return node;
}
const app = new App({ name: "Herdr 工作台", version: "1.1.0" });
const toggle = required("enabled", HTMLInputElement);
const switchLabel = required("switch-label", HTMLSpanElement);
const directory = required("workspace", HTMLInputElement);
const directoryLabel = required("workspace-label", HTMLSpanElement);
const list = required("tasks", HTMLDivElement);
const title = required("chat-title", HTMLHeadingElement);
const subtitle = required("chat-sub", HTMLParagraphElement);
const badge = required("status", HTMLSpanElement);
const timeline = required("timeline", HTMLDivElement);
const approval = required("approval", HTMLElement);
const activity = required("activity", HTMLDetailsElement);
const activityCaption = required("activity-caption", HTMLElement);
const activityItems = required("activity-items", HTMLDivElement);
const form = required("composer", HTMLFormElement);
const prompt = required("prompt", HTMLTextAreaElement);
const promptLabel = required("prompt-label", HTMLLabelElement);
const mode = required("mode", HTMLSelectElement);
const submit = required("submit", HTMLButtonElement);
const stop = required("stop", HTMLButtonElement);
const newTask = required("new", HTMLButtonElement);
const notice = required("notice", HTMLParagraphElement);

const states = { queued: "等待启动", running: "运行中", completed: "已完成", failed: "失败", interrupted: "已中断", waiting: "待审批" } as const;
const toolStates: Record<string, string> = { pending: "等待", in_progress: "执行中", completed: "完成", failed: "失败" };
const drafts = new Map<string, string>();
let panel: Panel | undefined;
let selected: TaskId | undefined;
let detail: Detail | undefined;
let busy = false;
let connected = false;
let refreshing = false;
let revision = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, style?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}
function statusOf(task: Task): keyof typeof states {
  return panel?.waiting?.includes(task.id) ? "waiting" : task.status;
}
function active(task: Task | undefined): boolean {
  return task?.status === "queued" || task?.status === "running";
}
function selectedTask(): Task | undefined {
  return detail?.task.id === selected ? detail?.task : panel?.tasks.find(task => task.id === selected);
}
function controls(): void {
  const task = selectedTask();
  const ready = connected && !!panel;
  const blocked = !ready || !panel?.enabled || busy || active(task) || (!!task && !task.conversation);
  toggle.disabled = !ready || busy;
  toggle.checked = panel?.enabled === true;
  switchLabel.textContent = panel ? (panel.enabled ? "联动已开启" : "联动已关闭") : "联动连接中";
  prompt.disabled = blocked;
  mode.disabled = blocked;
  submit.disabled = blocked;
  newTask.disabled = !ready || busy;
  stop.hidden = !active(task);
  stop.disabled = busy;
  for (const button of approval.querySelectorAll("button")) button.disabled = busy;
}

function applyPanel(next: Panel): void {
  panel = next;
  if (!directory.value && next.workspace) directory.value = next.workspace;
  directoryLabel.textContent = directory.value || "点击设置";
}
function renderList(): void {
  const seen = new Set<string>();
  const rows = (panel?.tasks ?? []).flatMap(task => {
    const session = task.conversation ?? task.id;
    if (seen.has(session)) return [];
    seen.add(session);
    const button = element("button", "", "task");
    button.type = "button";
    button.setAttribute("aria-pressed", String(task.id === selected || !!detail?.task.conversation && task.conversation === detail.task.conversation));
    button.append(element("strong", task.title), element("small", states[statusOf(task)]));
    button.addEventListener("click", () => choose(task.id));
    return [button];
  });
  list.replaceChildren(...(rows.length ? rows : [element("p", panel ? "暂无任务" : "正在连接…", "empty")]));
}
function message(role: "user" | "agent", text: string): HTMLElement {
  const row = element("article", "", "turn");
  row.dataset["role"] = role;
  row.append(element("span", role === "user" ? "你" : "Antigravity", "turn-label"), element("p", text, "turn-body"));
  return row;
}
function renderConversation(): void {
  const task = selectedTask();
  const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 70;
  title.textContent = task?.title ?? "新任务";
  subtitle.textContent = task ? task.cwd : "";
  badge.hidden = !task;
  if (task) {
    badge.textContent = states[statusOf(task)];
    badge.dataset["state"] = statusOf(task);
  }
  const visibleDetail = detail?.task.id === selected ? detail : undefined;
  if (visibleDetail) {
    const rows = visibleDetail.turns.flatMap(turn => [
      ...(turn.prompt ? [message("user", turn.prompt)] : []),
      ...(turn.output ? [message("agent", turn.output)] : []),
    ]);
    if (visibleDetail.prompt) rows.push(message("user", visibleDetail.prompt));
    if (visibleDetail.task.output) rows.push(message("agent", visibleDetail.task.output));
    else if (active(task)) rows.push(message("agent", "正在处理任务…"));
    timeline.replaceChildren(...rows);
    if (nearBottom) timeline.scrollTop = timeline.scrollHeight;
  } else {
    const welcome = element("div", "", "welcome");
    welcome.append(element("h2", task ? "正在读取对话" : panel ? "把下一项工作交给 Antigravity" : "正在连接本机 Herdr"));
    if (!task && panel) welcome.append(element("p", "任务会在 Herdr 后台运行，进度和结果会回到这里。"));
    timeline.replaceChildren(welcome);
  }
  promptLabel.textContent = task ? "继续这段对话" : "交给 Antigravity 的任务";
  prompt.placeholder = task ? "补充需求或继续追问…" : "描述目标、要处理的文件和期望结果…";
  submit.textContent = task ? "发送追问" : "派发任务";
  renderActivity(visibleDetail);
}
function renderActivity(value: Detail | undefined): void {
  const awaiting = value?.approval;
  approval.hidden = !awaiting;
  if (awaiting && value) {
    const buttons = element("div", "", "approval-buttons");
    for (const option of awaiting.options) {
      const button = element("button", option.title, option.kind === "allow_once" ? "primary" : "quiet");
      button.type = "button";
      button.addEventListener("click", () => void perform(async () => {
        await call("herdr_permission", { id: value.task.id, request: awaiting.id, option: option.id });
        await refresh();
      }));
      buttons.append(button);
    }
    approval.replaceChildren(element("h3", "需要审批"), element("p", awaiting.title),
      ...(awaiting.detail ? [element("pre", awaiting.detail)] : []), buttons);
  } else approval.replaceChildren();
  const entries = value?.activity ?? [];
  activity.hidden = entries.length === 0;
  activityCaption.textContent = "工具活动 · " + entries.length;
  const expanded = new Set(Array.from(activityItems.querySelectorAll("details[open]"), item => item.getAttribute("data-id")));
  activityItems.replaceChildren(...entries.map(entry => {
    const row = element("details", "", "tool");
    row.dataset["id"] = entry.id;
    row.open = expanded.has(entry.id);
    row.append(element("summary", entry.title + " · " + (toolStates[entry.status] ?? entry.status)));
    if (entry.detail) row.append(element("pre", entry.detail));
    for (const change of entry.changes) {
      const comparison = element("div", "", "diff");
      for (const [label, content] of [["改动前", change.before ?? "新文件"], ["改动后", change.after]]) {
        const column = element("div", "");
        column.append(element("strong", label ?? ""), element("pre", content ?? ""));
        comparison.append(column);
      }
      row.append(element("p", change.path), comparison);
    }
    return row;
  }));
}
function render(): void {
  renderList();
  renderConversation();
  controls();
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const answer = await app.callServerTool({ name, arguments: args });
  if (answer.isError) {
    const message = answer.content.find(item => item.type === "text");
    throw new DispatchError(message?.text ?? "操作失败。");
  }
  return answer.structuredContent;
}
async function refresh(): Promise<void> {
  if (!connected || refreshing) return;
  refreshing = true;
  const requested = selected;
  const version = revision;
  try {
    const [next, nextDetail] = await Promise.all([
      call("herdr_tasks").then(result => panelSchema.parse(result)),
      requested ? call("herdr_detail", { id: requested }).then(result => detailSchema.parse(result)) : Promise.resolve(undefined),
    ]);
    if (version !== revision) return;
    const changed = JSON.stringify(next.tasks) !== JSON.stringify(panel?.tasks)
      || next.enabled !== panel?.enabled || JSON.stringify(next.waiting) !== JSON.stringify(panel?.waiting)
      || JSON.stringify(nextDetail) !== JSON.stringify(detail);
    applyPanel(next);
    detail = nextDetail;
    if (changed) render();
    if (next.workerStatus) notice.textContent = next.workerStatus;
    if (!detail && requested) notice.textContent = "未找到任务。";
  } finally { refreshing = false; }
}
async function perform(operation: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  revision += 1;
  notice.textContent = "";
  controls();
  try { await operation(); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    notice.textContent = error.message;
  } finally {
    busy = false;
    controls();
  }
}
function choose(id?: TaskId): void {
  if (id === selected) return;
  drafts.set(selected ?? "", prompt.value);
  selected = id;
  revision += 1;
  detail = undefined;
  prompt.value = drafts.get(selected ?? "") ?? "";
  render();
  if (selected) void perform(async () => {
    const target = selected;
    const version = revision;
    if (!target) return;
    const next = detailSchema.parse(await call("herdr_detail", { id: target }));
    if (version === revision) {
      detail = next;
      mode.value = next.mode;
      render();
    }
  });
}
function send(): void {
  if (!panel?.enabled || busy || !connected || !form.reportValidity()) return;
  const input = prompt.value.trim();
  if (!input) return;
  const task = selectedTask();
  const cwd = directory.value.trim();
  if (!task && !cwd) {
    notice.textContent = "请设置工作目录。";
    directory.closest("details")?.setAttribute("open", "");
    directory.focus();
    return;
  }
  const execution = taskMode.parse(mode.value);
  void perform(async () => {
    const result = await (task
      ? call("herdr_continue", { id: task.id, prompt: input, mode: execution })
      : call("herdr_dispatch", { title: Array.from(input.replace(/\s+/gu, " ")).slice(0, 34).join(""), cwd, prompt: input, mode: execution }));
    const next = panelSchema.parse(result);
    drafts.delete(selected ?? "");
    prompt.value = "";
    selected = next.selected ?? next.tasks[0]?.id;
    applyPanel(next);
    detail = selected ? detailSchema.parse(await call("herdr_detail", { id: selected })) : undefined;
    render();
  });
}

toggle.addEventListener("change", () => {
  const enabled = toggle.checked;
  void perform(async () => { applyPanel(panelSchema.parse(await call("herdr_set_enabled", { enabled }))); render(); });
});
directory.addEventListener("input", () => { directoryLabel.textContent = directory.value || "点击设置"; });
newTask.addEventListener("click", () => { choose(); prompt.focus(); });
stop.addEventListener("click", () => {
  const id = selected;
  if (id) void perform(async () => { applyPanel(panelSchema.parse(await call("herdr_stop", { id }))); render(); });
});
submit.addEventListener("click", send);
form.addEventListener("submit", event => { event.preventDefault(); send(); });
prompt.addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
function theme(context: ReturnType<App["getHostContext"]>): void {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}
app.addEventListener("hostcontextchanged", theme);
app.addEventListener("toolresult", result => {
  const incoming = panelSchema.safeParse(result.structuredContent);
  if (incoming.success && !busy) { applyPanel(incoming.data); render(); }
});
void perform(async () => {
  await app.connect();
  connected = true;
  theme(app.getHostContext());
  await refresh();
  window.setInterval(() => {
    if (document.hidden || busy) return;
    void refresh().catch(error => { if (error instanceof Error) notice.textContent = error.message; });
  }, 1400);
});
