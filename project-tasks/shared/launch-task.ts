import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { statusSchema } from "./schema";

export const launchedTaskRpc = defineRpc({
  name: "project-notes.launched-task",
  input: z.object({
    launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
    agentId: z.string().min(1).max(512),
    itemId: z.string().uuid(),
  }),
  output: z.object({
    projectId: z.string().min(1).max(512),
    id: z.string().uuid(),
    revision: z.number().int().positive(),
    status: statusSchema,
    title: z.string(),
  }).nullable(),
});

export type LaunchTaskLink = z.infer<typeof launchedTaskRpc.input>;
export type LaunchedTask = NonNullable<z.infer<typeof launchedTaskRpc.output>>;
