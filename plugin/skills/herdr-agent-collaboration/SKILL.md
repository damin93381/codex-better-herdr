---
name: herdr-agent-collaboration
description: 在 Herdr 中让 Codex CLI、Antigravity CLI（agy）等终端 Agent 互相派发任务、回传结果和讨论方案。用户要求跨窗格联动、相互指挥或用另一 Agent 复核时使用。
---

# Herdr Agent 协作

Herdr 负责把消息送进指定窗格。每个 Agent 独立维护聊天历史。通过明确的任务消息或共享回执文件传递所需上下文，由发起人核对结果并收尾。

## 确认当前会话和目标

在 Herdr 窗格里运行：

```bash
test "${HERDR_ENV:-}" = 1 && herdr pane current --current && herdr agent list
```

从列表中用实际窗格 ID 或唯一 Agent 名称定位对方，并核对 `workspace_id`、`cwd`、Agent 类型和状态。优先使用同一个工作目录中的窗格。目标处于 `idle` 或 `done` 时再提交。若当前在 Codex 桌面聊天外层，可用已配置的 `herdr_tui_status`、`herdr_tui_send` 和 `herdr_tui_receive` 给当前 agy 派发并收取回执。要测试 agy 回指令给 Codex，需要一个实际运行的 Codex 窗格。

## 派发与复核

把目标、范围、所需背景、验收条件和回执编号放在同一条消息里。明确哪些文件可以读写，以及对方这轮是只回复还是可以回传指令。以实际列表中的目标填入 `peer`，用 `message` 保存消息正文：

```bash
herdr agent prompt "$peer" "$message" --wait --timeout 120000
herdr agent read "$peer" --source recent-unwrapped --lines 80
```

`--wait` 等待 Agent 状态变化。验收时还要找到本轮真实回答或产物，区分终端回显的请求原文和对方的答复。目标还在工作时用 `--source visible` 查看进度。若备用屏幕或窄窗格截断正文，约定在共同工作目录写一份独立的 Markdown 回执，例如 `peer-014-review.md`。让回执首行带编号，作者返回路径，接收方直接读文件核对结论和证据。

## 双向讨论

1. 发起人先给出方案或问题，请对方回一个具体反例、证据或修改建议。
2. 需要对方主动回指令时，发起人再发送一条 **不带 `--wait`** 的消息，并结束本轮。消息里写明自己的 Agent 名称或窗格 ID、需要复核的要点和收尾条件。
3. 对方先执行 `herdr agent wait "$sender" --until idle --until done --timeout 60000`，再向发起人派发限时复核。发起人直接给结论，这轮结束。由收到最终回复的一方记录达成的决定、证据和分歧。

同步等待只放在一边。发起人还在等待回执时，接收方可以先提供结果；需要发回新任务时，等发起人恢复空闲再发。讨论默认做到提出方案、指出反例、给出修订结论为止。

## 恢复故障

- 遇到 `blocked`，先用 `herdr agent get "$peer"` 和 `herdr agent read "$peer" --source visible` 看当前提示。agy 的默认模式可能要求确认跨窗格命令，按现有授权核对具体目标和操作。
- 遇到 `PermissionDenied` 或 `Operation not permitted`，检查当前 Agent 是否获准访问该 Herdr 会话的 Unix socket。需要配置时，由用户或控制方明确授权该 socket 的访问。参考 [Codex 权限配置](https://learn.chatgpt.com/docs/permissions#unix-sockets)。
- 遇到 `timeout` 或 `agent_prompt_stalled`，先检查目标状态、回执编号和共享文件，再决定是否重试。已交付的请求可能仍在处理。

命令参数以 `herdr agent prompt --help` 和 [Herdr Agent 自动化文档](https://herdr.dev/tui/docs/agent-automation/) 为准。
