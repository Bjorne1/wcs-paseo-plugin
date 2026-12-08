import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { taskPlacementSchema } from "./schema";

export const taskCreationSettings = defineSettings({
  id: "task-creation",
  scope: "host",
  version: 1,
  schema: z.object({
    projectId: z.string().min(1).max(512).nullable().default(null),
    placement: taskPlacementSchema.default("top"),
  }),
});

export const agentDefaultsSchema = z.object({
  provider: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
  modeId: z.string().max(256),
  thinkingOptionId: z.string().max(256),
});
export type AgentDefaults = z.infer<typeof agentDefaultsSchema>;

export const taskLaunchSettings = defineSettings({
  id: "task-launch",
  scope: "host",
  version: 1,
  schema: z.object({
    includeTitle: z.boolean().default(false),
    agent: agentDefaultsSchema.nullable().default(null),
  }),
});
