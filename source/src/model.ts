import { z } from "zod";

export const taskId = z.uuid().brand<"TaskId">();
export type TaskId = z.infer<typeof taskId>;
export const prompt = z.string().trim().min(1).max(24000);
export const taskStatus = z.enum(["queued", "running", "completed", "failed", "interrupted"]);
export const taskSchema = z.object({
  id: taskId, title: z.string(), cwd: z.string(), conversation: z.string().nullable(),
  status: taskStatus, output: z.string(), updatedAt: z.number(),
});
export const panelSchema = z.object({
  enabled: z.boolean(), tasks: z.array(taskSchema), workerStatus: z.string().nullable(),
  workspace: z.string().nullable().optional(),
  waiting: z.array(taskId).optional(),
  selected: taskId.optional(),
});
export const taskMode = z.enum(["default", "plan"]);
export type Task = Readonly<z.infer<typeof taskSchema>>;
export type Panel = Readonly<z.infer<typeof panelSchema>>;
export const approvalSchema = z.object({
  id: z.uuid(), title: z.string(), detail: z.string(),
  options: z.array(z.object({ id: z.string(), title: z.string(), kind: z.string() })),
});
export const activitySchema = z.object({
  id: z.string(), title: z.string(), status: z.string(), detail: z.string(), changes: z.array(z.object({
    path: z.string(), before: z.string().nullable(), after: z.string(),
  })),
});
export const detailSchema = z.object({
  task: taskSchema, prompt: z.string().nullable(), mode: taskMode,
  approval: approvalSchema.nullable(), activity: z.array(activitySchema),
  turns: z.array(z.object({ id: taskId, prompt: z.string().nullable(), output: z.string(), status: taskStatus })),
});
export type Approval = Readonly<z.infer<typeof approvalSchema>>;
export type Activity = Readonly<z.infer<typeof activitySchema>>;
export type Detail = Readonly<z.infer<typeof detailSchema>>;
export type TaskMode = z.infer<typeof taskMode>;

export class DispatchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DispatchError";
  }
}
