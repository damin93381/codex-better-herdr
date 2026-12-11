# codex-better-herdr

Codex Better Herdr 是面向 macOS 的多 Agent 联用插件。它在 Codex 聊天右侧打开 Herdr TUI，让 Codex 与 Claude Code、Gemini CLI、OpenCode 等终端 Agent 在同一个工作目录协作。新建会话时，插件默认启动并显示已安装的 Antigravity CLI（`agy`）。

## 安装和升级

需要支持本地插件的 Codex 桌面端、Node.js 24 或更新版本、Herdr。使用 `agy` 前请先安装并登录。插件支持 Apple Silicon 和 Intel Mac，已用 Herdr 0.9.5 验证。[Herdr 安装指南](https://herdr.dev/tui/docs/install/) · [Antigravity CLI 入门](https://antigravity.google/docs/getting-started?tab=cli)

### 首次安装

```bash
codex plugin marketplace add damin93381/codex-better-herdr
codex plugin add codex-better-herdr@codex-better-herdr
```

### 升级已安装的插件

```bash
codex plugin marketplace upgrade codex-better-herdr
codex plugin add codex-better-herdr@codex-better-herdr
```

升级后，关闭已打开的 Herdr 标签页，再从入口打开。

## 图文上手

```mermaid
flowchart LR
    chat["本地 Codex 聊天"] --> launch["右侧 + → 启动 Herdr"] --> current["打开当前聊天的 Herdr"]
    sidebar["左侧插件栏里的 Herdr"] --> recent["回到上次从右侧启动的会话"]
```

1. **打开当前聊天的 Herdr。** 进入一个本地 Codex 聊天，在右侧面板点 **+ → 启动 Herdr**。看到「已连接」后即可使用。插件按这条聊天的 ID 和工作目录启动或复用会话，打开面板不会新增聊天消息。
2. **直接在 agy 里输入。** 本机已安装 `agy` 时，新建联动会话会自动启动并全屏显示它。点击 agy 的输入行，豆包拼音选字和语音会进入当前草稿，按回车提交。
3. **从左侧回到上次会话。** 将 **Herdr** 固定到左侧插件栏，之后点击它即可返回上次从右侧启动的会话。要切换绑定，先进入目标聊天，再从右侧启动一次。

| 想做什么 | 操作 |
| --- | --- |
| 收起或展开 Codex 右侧面板 | 保留 Herdr 标签页，在分屏模式下按 `⌘⌥B`。 |
| 在 agy 全屏与上下分屏间切换 | 在 Herdr 终端按 `Ctrl+b`，再按 `z`。 |
| 使用其他 Agent | 在同一个 Herdr 工作区另开窗格，运行已安装的 Agent CLI。 |
| 让 Codex 派任务给 agy | 在 Codex 聊天中说「把这个任务交给右侧 agy」。派发时可以附上任务摘要。 |
| 收取 agy 任务回执 | 在 Codex 聊天中说「收取 Herdr 反馈」。可以附上请求编号。 |

### 使用配套协作技能

安装插件后，在 Codex 聊天中输入 `$codex-better-herdr:herdr-agent-collaboration`，并写明要派发的任务或讨论议题。随包附带的 [Herdr Agent 协作](plugin/skills/herdr-agent-collaboration/SKILL.md) 会指导双方核对窗格、约定回执和交替提问。

如果也想在 agy 里主动调用这份技能，从仓库根目录执行以下两条命令。已有同名技能时，复制命令会保留现有文件。

```bash
skill_dir="$HOME/.gemini/config/skills/herdr-agent-collaboration"
mkdir -p "$skill_dir"
cp -n plugin/skills/herdr-agent-collaboration/SKILL.md "$skill_dir/SKILL.md"
```

在已打开的 agy 窗格里先执行 `/skills reload`，再用 `/herdr-agent-collaboration` 调用。 [Antigravity 技能文档](https://antigravity.google/docs/skills/)

## 常见问题

- 升级后若提示 **未能显示启动 Herdr**，完全退出并重开 Codex，再打开 Herdr。
- 插件找不到 **Node** 时，确认 Codex 的 `PATH` 能找到 Node。插件默认查找 `~/.local/bin/herdr`，可用 `HERDR_DISPATCH_TUI` 指定其他位置的 **Herdr** 可执行文件。
- 若 Herdr 里的 Codex CLI 提示 **会话在另一个应用中打开**，等桌面端释放会话后，在 CLI 按 `r` 重试。桌面 Codex 和 CLI 共用本地聊天历史，同一聊天一次由一个实例写入。

## 从源码构建

使用 Bun 1.4.3 或兼容版本，在仓库根目录运行：

```bash
bash source/build.sh
```

`source/` 包含插件源码，`plugin/` 包含可直接安装的构建产物和第三方许可声明。
