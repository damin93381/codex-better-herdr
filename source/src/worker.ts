import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { RequestPermissionResponse, ToolCallContent, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { z } from "zod";
import { DispatchError, taskId } from "./model.js";
import type { Activity, TaskId } from "./model.js";
import { TaskStore } from "./store.js";

function visible(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");
}

// Antigravity can emit a Google RPC failure as a message followed by ACP end_turn.
function isServiceFailure(text: string): boolean {
  return /^⚠\uFE0F?\s+[A-Z][A-Z_]+\s+\(code [45]\d{2}\):/u.test(text);
}

function report(state: "working" | "done" | "error" | "blocked"): void {
  process.stdout.write("\u001b]7501;state=" + state + ":app=agy\u001b\\");
}

function textContent(content: readonly ToolCallContent[]): string {
  return visible(content.flatMap(block => block.type === "content" && block.content.type === "text"
    ? [block.content.text] : []).join("\n")).slice(0, 5000);
}

function recordActivity(update: ToolCallUpdate, previous: Activity | undefined): Activity {
  const changes = update.content?.flatMap(block => block.type === "diff" ? [{
    path: block.path, before: block.oldText?.slice(0, 6000) ?? null, after: block.newText.slice(0, 6000),
  }] : []);
  return {
    id: update.toolCallId,
    title: update.title ?? previous?.title ?? update.name ?? "Antigravity 工具",
    status: update.status ?? previous?.status ?? "pending",
    detail: update.content ? textContent(update.content) : previous?.detail ?? "",
    changes: changes?.length ? changes : previous?.changes ?? [],
  };
}

async function run(store: TaskStore, agy: string, id: TaskId): Promise<void> {
  const task = store.get(id);
  const input = store.claim(id);
  if (!input) return;
  report("working");
  console.log("Antigravity · " + task.title);
  const child = spawn(agy, ["acp", "--sandbox"], {
    cwd: task.cwd, stdio: "pipe",
  });
  let diagnostic = "";
  let spawnError: Error | undefined;
  child.on("error", error => { spawnError = error; });
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    diagnostic = (diagnostic + data).slice(-1800);
  });

  const clientApp = client({ name: "herdr-workbench" });
  const updates = new Map<string, Activity>();
  const lifecycle = new AbortController();
  let permissionQueue: Promise<void> = Promise.resolve();
  let sending = false;

  clientApp.onNotification(methods.client.session.update, ({ params: { update } }) => {
    if (!sending) return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      const text = visible(update.content.text);
      store.append(id, text);
      process.stdout.write(text);
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const activity = recordActivity(update, updates.get(update.toolCallId));
      updates.set(update.toolCallId, activity);
      store.activity(id, activity);
    }
  });
  clientApp.onRequest(methods.client.session.requestPermission, ({ params }) => {
    const pending = permissionQueue.then(async (): Promise<RequestPermissionResponse> => {
      if (lifecycle.signal.aborted || store.stopping(id)) return { outcome: { outcome: "cancelled" } };
      store.ask(id, {
        id: randomUUID(), title: params.toolCall.title ?? "Antigravity 请求权限",
        detail: textContent(params.toolCall.content ?? []) ||
          visible(JSON.stringify(params.toolCall.rawInput ?? "", null, 2)).slice(0, 4000),
        options: params.options.map(option => ({ id: option.optionId, title: option.name, kind: option.kind })),
      });
      report("blocked");
      try {
        while (!lifecycle.signal.aborted && !store.stopping(id)) {
          const optionId = store.decision(id);
          if (optionId) return { outcome: { outcome: "selected", optionId } };
          await delay(250, undefined, { signal: lifecycle.signal });
        }
        return { outcome: { outcome: "cancelled" } };
      } catch (error) {
        if (lifecycle.signal.aborted) return { outcome: { outcome: "cancelled" } };
        throw error;
      } finally {
        store.clearApproval(id);
        if (!lifecycle.signal.aborted && !store.stopping(id)) report("working");
      }
    });
    permissionQueue = pending.then(() => undefined, () => undefined);
    return pending;
  });

  const outputStream = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(chunk, error => error ? reject(error) : resolve());
      });
    },
  });
  const inputStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of child.stdout) {
          if (Buffer.isBuffer(chunk)) controller.enqueue(new Uint8Array(chunk));
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  const connection = clientApp.connect(ndJsonStream(outputStream, inputStream));
  const timeout = AbortSignal.timeout(25 * 60 * 1000);
  const deadline = () => connection.close(new DispatchError("Antigravity 任务超过 25 分钟。"));
  timeout.addEventListener("abort", deadline, { once: true });
  let cancelWatcher: ReturnType<typeof setInterval> | undefined;
  let cancelDeadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const flags = await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
      { cancellationSignal: AbortSignal.timeout(30000), stopWaitingOnCancel: true });
    const cwd = task.cwd;
    const session = task.conversation;
    let sessionId: string;
    if (session) {
      if (flags.agentCapabilities?.sessionCapabilities?.resume) {
        await connection.agent.request(methods.agent.session.resume, { sessionId: session, cwd, mcpServers: [] },
          { cancellationSignal: AbortSignal.timeout(45000), stopWaitingOnCancel: true });
      } else {
        await connection.agent.request(methods.agent.session.load, { sessionId: session, cwd, mcpServers: [] },
          { cancellationSignal: AbortSignal.timeout(45000), stopWaitingOnCancel: true });
      }
      sessionId = session;
    } else {
      const created = await connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] },
        { cancellationSignal: AbortSignal.timeout(45000), stopWaitingOnCancel: true });
      sessionId = created.sessionId;
    }
    store.setConversation(id, sessionId);
    if (store.stopping(id)) {
      store.finish(id, "interrupted", "任务已取消。");
      return;
    }
    const modeId = store.runMode(id);
    await connection.agent.request(methods.agent.session.setMode, { sessionId, modeId },
      { cancellationSignal: AbortSignal.timeout(20000), stopWaitingOnCancel: true });
    cancelWatcher = setInterval(() => {
      if (!store.stopping(id) || cancelDeadline) return;
      void connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(error => connection.close(error));
      cancelDeadline = setTimeout(() => connection.close(new DispatchError("任务已取消。")), 5000);
    }, 250);
    sending = true;
    const result = await connection.agent.request(methods.agent.session.prompt, {
      sessionId, prompt: [{ type: "text", text: input }],
    });
    const output = store.get(id).output.trim();
    const cancelled = store.stopping(id) || result.stopReason === "cancelled";
    const completed = result.stopReason === "end_turn" && !isServiceFailure(output);
    store.finish(id, cancelled ? "interrupted" : completed ? "completed" : "failed",
      output || (cancelled ? "任务已取消。" : "Antigravity 结束了本轮执行。"));
    report(cancelled || completed ? "done" : "error");
  } catch (error) {
    const message = store.stopping(id) ? "任务已取消。" :
      visible(spawnError?.message || (error instanceof Error ? error.message : diagnostic || "Antigravity 执行失败。"));
    const existing = store.get(id).output.trim();
    store.finish(id, store.stopping(id) ? "interrupted" : "failed", [existing, message].filter(Boolean).join("\n\n"));
    console.error(message);
    report("error");
  } finally {
    lifecycle.abort();
    timeout.removeEventListener("abort", deadline);
    clearInterval(cancelWatcher);
    clearTimeout(cancelDeadline);
    connection.close();
    child.kill();
  }
}

const [path, agy, id] = z.tuple([z.string(), z.string(), taskId]).parse(process.argv.slice(2));
await run(new TaskStore(path), agy, id);
