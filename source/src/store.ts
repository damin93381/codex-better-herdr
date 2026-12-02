import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { activitySchema, approvalSchema, DispatchError, taskId, taskMode, taskSchema, taskStatus } from "./model.js";
import type { Activity, Approval, Detail, Task, TaskId, TaskMode } from "./model.js";

export const dbPath = process.env["HERDR_DISPATCH_DB"] ??
  join(homedir(), "Library", "Application Support", "Codex", "Herdr Dispatch", "tasks.sqlite");

export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
      );
      INSERT OR IGNORE INTO settings VALUES (1, 1);
      CREATE TABLE IF NOT EXISTS herdr_launcher (
        id INTEGER PRIMARY KEY CHECK (id = 1), thread_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, conversation TEXT,
        status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', prompt TEXT,
        updatedAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_conversation ON tasks(conversation)
        WHERE conversation IS NOT NULL AND status IN ('queued', 'running');
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, parent TEXT, input TEXT NOT NULL, mode TEXT NOT NULL,
        stop INTEGER NOT NULL DEFAULT 0, approval TEXT, decision TEXT
      );
      CREATE TABLE IF NOT EXISTS activity (
        task TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(task, id)
      );
    `);
  }

  enabled(): boolean {
    return this.db.prepare("SELECT enabled FROM settings WHERE id = 1").get()?.["enabled"] === 1;
  }

  setEnabled(enabled: boolean): void {
    this.db.prepare("UPDATE settings SET enabled = ? WHERE id = 1").run(Number(enabled));
  }

  launcherThread(): string | undefined {
    const row = this.db.prepare("SELECT thread_id FROM herdr_launcher WHERE id = 1").get();
    return z.uuid().safeParse(row?.["thread_id"]).data;
  }

  rememberLauncherThread(threadId: string): void {
    this.db.prepare(`
      INSERT INTO herdr_launcher (id, thread_id) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET thread_id = excluded.thread_id
    `).run(threadId);
  }

  list(): Task[] {
    return z.array(taskSchema).parse(this.db.prepare(`
      SELECT id, title, cwd, conversation, status, output, updatedAt FROM tasks
      ORDER BY updatedAt DESC LIMIT 30
    `).all());
  }

  active(): Task[] {
    return z.array(taskSchema).parse(this.db.prepare(`
      SELECT id, title, cwd, conversation, status, output, updatedAt FROM tasks
      WHERE status IN ('queued', 'running')
    `).all());
  }

  get(id: TaskId): Task {
    const row = this.db.prepare(`
      SELECT id, title, cwd, conversation, status, output, updatedAt FROM tasks WHERE id = ?
    `).get(id);
    if (!row) throw new DispatchError("找不到这项任务。");
    return taskSchema.parse(row);
  }

  enqueue(task: Readonly<{ id: TaskId; title: string; cwd: string; conversation: string | null; prompt: string; mode: TaskMode; parent: TaskId | null }>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare(`
      INSERT INTO tasks (id, title, cwd, conversation, prompt, status, updatedAt)
      SELECT ?, ?, ?, ?, ?, 'queued', ? WHERE (SELECT enabled FROM settings WHERE id = 1) = 1
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE conversation = ? AND status IN ('queued', 'running'))
      `).run(task.id, task.title, task.cwd, task.conversation, task.prompt, Date.now(), task.conversation);
      if (result.changes === 0) throw new DispatchError(this.enabled()
        ? "这个 Antigravity 会话已有任务运行中。" : "Herdr 联动已关闭。请先打开开关。");
      this.db.prepare("INSERT INTO runs (id, parent, input, mode) VALUES (?, ?, ?, ?)")
        .run(task.id, task.parent, task.prompt, task.mode);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claim(id: TaskId): string | null {
    const row = this.db.prepare("SELECT prompt FROM tasks WHERE id = ? AND status = 'queued'").get(id);
    const queuedPrompt = row?.["prompt"];
    if (typeof queuedPrompt !== "string") return null;
    const result = this.db.prepare(`
      UPDATE tasks SET status = 'running', prompt = NULL, updatedAt = ?
      WHERE id = ? AND status = 'queued'
    `).run(Date.now(), id);
    return result.changes === 1 ? queuedPrompt : null;
  }

  setConversation(id: TaskId, conversation: string): void {
    this.db.prepare(`
      UPDATE tasks SET conversation = ?, updatedAt = ? WHERE id = ? AND status = 'running'
    `).run(conversation, Date.now(), id);
  }

  runMode(id: TaskId): TaskMode {
    return taskMode.parse(this.db.prepare("SELECT mode FROM runs WHERE id = ?").get(id)?.["mode"] ?? "default");
  }

  append(id: TaskId, text: string): void {
    this.db.prepare("UPDATE tasks SET output = substr(output || ?, 1, 40000), updatedAt = ? WHERE id = ? AND status = 'running'")
      .run(text, Date.now(), id);
  }

  activity(id: TaskId, value: Activity): void {
    this.db.prepare(`
      INSERT INTO activity (task, id, payload) VALUES (?, ?, ?)
      ON CONFLICT (task, id) DO UPDATE SET payload = excluded.payload
    `).run(id, value.id, JSON.stringify(value));
  }

  ask(id: TaskId, approval: Approval): void {
    this.db.prepare("UPDATE runs SET approval = ?, decision = NULL WHERE id = ?").run(JSON.stringify(approval), id);
  }

  decide(id: TaskId, request: string, option: string): void {
    const result = this.db.prepare(`
      UPDATE runs SET decision = ?
      WHERE id = ? AND decision IS NULL AND stop = 0 AND json_extract(approval, '$.id') = ?
        AND EXISTS (SELECT 1 FROM json_each(approval, '$.options') WHERE json_extract(value, '$.id') = ?)
        AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = runs.id AND status = 'running')
    `).run(option, id, request, option);
    if (result.changes === 0) throw new DispatchError("这条审批已处理或已失效。");
  }

  decision(id: TaskId): string | null {
    const result = this.db.prepare("SELECT decision FROM runs WHERE id = ?").get(id)?.["decision"];
    return typeof result === "string" ? result : null;
  }

  clearApproval(id: TaskId): void {
    this.db.prepare("UPDATE runs SET approval = NULL, decision = NULL WHERE id = ?").run(id);
  }

  waiting(): TaskId[] {
    return z.array(taskId).parse(this.db.prepare(`
      SELECT tasks.id FROM runs JOIN tasks ON tasks.id = runs.id
      WHERE tasks.status = 'running' AND approval IS NOT NULL AND decision IS NULL AND stop = 0
    `).all().map(row => row["id"]));
  }

  stop(id: TaskId): void {
    this.finish(id, "interrupted", "任务已取消。", true);
    const result = this.db.prepare("UPDATE runs SET stop = 1 WHERE id = ?").run(id);
    if (!result.changes && this.get(id).status === "running") throw new DispatchError("这个旧任务请在原终端中停止。");
  }

  stopping(id: TaskId): boolean {
    return this.db.prepare("SELECT stop FROM runs WHERE id = ?").get(id)?.["stop"] === 1;
  }

  detail(id: TaskId): Detail {
    const task = this.get(id);
    const run = this.db.prepare("SELECT input, mode, approval, decision, stop FROM runs WHERE id = ?").get(id);
    const payload = run?.["approval"];
    const turnSchema = z.object({ id: taskId, prompt: z.string().nullable(), output: z.string(), status: taskStatus });
    const turns = z.array(turnSchema).parse(this.db.prepare(`
      WITH RECURSIVE thread(id) AS (
        SELECT ? UNION SELECT runs.parent FROM runs JOIN thread ON runs.id = thread.id WHERE runs.parent IS NOT NULL
      )
      SELECT tasks.id, runs.input AS prompt, tasks.output, tasks.status
      FROM thread JOIN tasks ON tasks.id = thread.id LEFT JOIN runs ON runs.id = tasks.id
      WHERE tasks.id <> ? ORDER BY tasks.updatedAt DESC LIMIT 12
    `).all(id, id)).reverse();
    return {
      task, prompt: typeof run?.["input"] === "string" ? run["input"] : null,
      mode: taskMode.parse(run?.["mode"] ?? "default"),
      approval: task.status === "running" && typeof payload === "string" && run?.["decision"] === null && run["stop"] === 0
        ? approvalSchema.parse(JSON.parse(payload)) : null,
      activity: this.db.prepare("SELECT payload FROM activity WHERE task = ? ORDER BY rowid DESC LIMIT 30").all(id)
        .reverse().map(row => activitySchema.parse(JSON.parse(z.string().parse(row["payload"])))),
      turns,
    };
  }

  finish(id: TaskId, status: "completed" | "failed" | "interrupted", output: string, queuedOnly = false): void {
    this.db.prepare(`
      UPDATE tasks SET status = ?, output = ?, prompt = NULL, updatedAt = ?
      WHERE id = ? AND (status = 'queued' OR (status = 'running' AND ? = 0))
    `).run(status, output.slice(0, 40000), Date.now(), id, Number(queuedOnly));
    if (!queuedOnly) this.clearApproval(id);
  }
}

export function terminalName(id: TaskId): string {
  return "agy-" + id.replaceAll("-", "").slice(0, 27);
}
