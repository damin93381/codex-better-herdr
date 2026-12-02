# codex-better-herdr

Codex Better Herdr 是面向 macOS 的 Codex 插件。它在 Codex 右侧打开原生 Herdr 终端，把当前 Codex 聊天和 Antigravity CLI（`agy`）放进同一个工作目录。Codex 可以给 `agy` 派任务，再按请求编号收取回执。

## 安装

需要支持本地插件的 Codex、Node.js 24 或更新版本、Herdr 和已登录的 Antigravity CLI。右侧终端支持 Apple Silicon 和 Intel Mac。构建和本机联用使用 Herdr 0.9.5。

```bash
codex plugin marketplace add damin93381/codex-better-herdr
codex plugin add codex-better-herdr@codex-better-herdr
```

已安装的用户可以先刷新市场，再安装新版。

```bash
codex plugin marketplace upgrade codex-better-herdr
codex plugin add codex-better-herdr@codex-better-herdr
```

Node.js 需要在 Codex 的 `PATH` 中。插件默认从 `~/.local/bin/herdr` 启动 Herdr，可用环境变量 `HERDR_DISPATCH_TUI` 指定安装在其他位置的 Herdr 可执行文件。安装 Herdr 和登录 Antigravity CLI 请参阅各自的官方指南。

- [Herdr 安装指南](https://herdr.dev/tui/docs/install/)
- [Antigravity CLI 入门](https://antigravity.google/docs/cli-getting-started)

## 使用

1. 在本地 Codex 聊天的右侧面板点「+」→「启动 Herdr」。插件按当前聊天 ID 和工作目录启动或复用 `codex resume` 窗格，打开面板不会向聊天发送消息。保留标签页，在分屏模式下可用 `⌘⌥B` 收起或展开右侧面板。
2. 本机已安装 `agy` 时，新建联动会话会自动在同一标签页启动并全屏显示 `agy`。在 Herdr 终端按 `Ctrl+b`，再按 `z`，即可切回上下分屏。点击 agy 的输入行后，豆包拼音选字和语音输入会进入当前草稿，由用户按回车提交。
3. 在 Codex 聊天中说「把这个任务交给右侧 agy」。派发时可共享一份任务摘要。说「收取 Herdr 反馈」可查看最新回执，也可指定请求编号。

可以把「Herdr」固定到左侧插件栏。点击后会打开上次从右侧启动的会话。如果升级后已有聊天提示「未能显示启动 Herdr」，完全退出并重开 Codex 后再试。

桌面 Codex 和 Herdr 里的 Codex CLI 读取同一个聊天的本地历史。同一聊天一次由一个实例写入。CLI 显示“会话在另一个应用中打开”时，需等桌面端释放会话，再在 CLI 按 `r` 重试。任务派发和回执也可直接通过桌面 Codex 完成。

## 从源码构建

使用 Bun 1.4.3 或兼容版本，在仓库根目录运行：

```bash
bash source/build.sh
```

`source/` 包含插件源码，`plugin/` 包含可直接安装的构建产物和第三方许可声明。
