import { z } from "zod";
import { DispatchError, prompt } from "./model.js";
import { dbPath, TaskStore } from "./store.js";
import { tuiOpenChat } from "./tui-chat.js";
import { tuiPublish, tuiReceive, tuiRequestId, tuiScope, tuiSend, tuiStatus, tuiSummary } from "./tui-link.js";

async function main(): Promise<void> {
  const [cwd, threadId, action, value, summary] = process.argv.slice(2);
  const scope = z.object(tuiScope).parse({ cwd, threadId });
  const command = z.enum(["open", "status", "publish", "send", "receive"]).parse(action);
  if ((command === "open" || command === "publish" || command === "send") && !new TaskStore(dbPath).enabled()) {
    throw new DispatchError("Herdr 联动已关闭。");
  }
  switch (command) {
    case "open": {
      const opened = await tuiOpenChat(scope);
      new TaskStore(dbPath).rememberLauncherThread(opened.threadId);
      console.log(JSON.stringify(opened));
      break;
    }
    case "status":
      console.log(JSON.stringify(await tuiStatus(scope)));
      break;
    case "publish":
      console.log(JSON.stringify(await tuiPublish(scope, tuiSummary.parse(value))));
      break;
    case "send": {
      const context = summary === undefined ? undefined : tuiSummary.parse(summary);
      const sent = await tuiSend(scope, prompt.parse(value), context);
      console.log(JSON.stringify(sent));
      break;
    }
    case "receive": {
      const requestId = value === undefined ? undefined : tuiRequestId.parse(value);
      const { reply } = await tuiReceive(scope, requestId);
      if (!reply) throw new DispatchError("当前窗格还没有对应的完整回执。");
      console.log("[CODEX反馈] " + [reply.requestId, reply.revision, reply.status, reply.text].filter(Boolean).join(" | "));
      break;
    }
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(error instanceof DispatchError ? error.message : "Herdr 联用参数或运行环境无效。");
  process.exitCode = 1;
}
