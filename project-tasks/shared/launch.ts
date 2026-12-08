import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { taskLaunchSettings } from "./task-settings";

const optionSchema = z.object({ id: z.string(), label: z.string() });
const modelSchema = optionSchema.extend({
  isDefault: z.boolean(), thinkingOptions: z.array(optionSchema), defaultThinkingOptionId: z.string().nullable(),
});
const providerSchema = z.object({
  id: z.string(), label: z.string(), status: z.string(), error: z.string().nullable(),
  models: z.array(modelSchema), modes: z.array(optionSchema), defaultModeId: z.string().nullable(),
});
const launchProjectSchema = z.object({ id: z.string(), name: z.string(), path: z.string(), kind: z.string() });
const profileSchema = z.object({
  id: z.string(), name: z.string(), provider: z.string(), model: z.string().nullable(),
  modeId: z.string().nullable(), thinkingOptionId: z.string().nullable(),
});
const workspaceIdSchema = z.string().min(1).max(512);
const workspaceChoiceSchema = z.object({ mode: z.enum(["new", "existing"]), workspaceId: workspaceIdSchema.nullable() });
export type WorkspaceChoice = z.infer<typeof workspaceChoiceSchema>;
export const launchAgentOptionsRpc = defineRpc({
  name: "project-notes.launch-agent-options",
  input: z.object({}),
  output: z.object({ providers: z.array(providerSchema) }),
});
export const launchOptionsRpc = defineRpc({
  name: "project-notes.launch-options",
  input: z.object({
    projectId: z.string().max(512).optional(),
    usePreviousWorkspace: z.boolean().optional(),
    existingWorkspace: z.boolean().optional(),
    workspaceId: workspaceIdSchema.optional(),
  }),
  output: z.object({
    projects: z.array(launchProjectSchema), project: launchProjectSchema.nullable(), providers: z.array(providerSchema), profiles: z.array(profileSchema),
    workspaces: z.array(z.object({ id: workspaceIdSchema, name: z.string(), path: z.string() })).default([]),
    previous: workspaceChoiceSchema.default({ mode: "new", workspaceId: null }),
    settings: taskLaunchSettings.schema.default({ includeTitle: false, agent: null }),
    settingsError: z.string().optional(),
  }),
});
export const launchInputSchema = z.object({
  launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
  sourceProjectId: z.string().min(1).max(512),
  itemId: z.string().uuid(),
  projectId: z.string().min(1).max(512),
  title: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(32500),
  isolation: z.enum(["local", "worktree"]).optional(),
  workspaceId: workspaceIdSchema.optional(),
  baseBranch: z.string().trim().max(200).optional(),
  profileId: z.string().max(512).nullable().optional(),
  provider: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
  modeId: z.string().max(256).nullable().optional(),
  thinkingOptionId: z.string().max(256).nullable().optional(),
}).refine(input => input.workspaceId
  ? input.isolation === undefined && input.baseBranch === undefined
  : input.isolation !== undefined && (!input.baseBranch || input.isolation === "worktree"));
export const launchReceiptSchema = z.object({
  launchId: z.string(),
  stage: z.enum(["prepared", "creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending", "started", "rejected", "uncertain"]),
  workspaceId: z.string().nullable(), agentId: z.string().nullable(),
  error: z.string().nullable(), replayed: z.boolean(),
});
export const launchRpc = defineRpc({ name: "project-notes.launch", input: launchInputSchema, output: launchReceiptSchema });
export const launchStatusRpc = defineRpc({
  name: "project-notes.launch-status", input: z.object({ launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/), waitForCompletion: z.boolean().optional() }),
  output: launchReceiptSchema.nullable(),
});
/**
 * What a launch record says, for task cards and the note's detail: the stage reached, what it created, when. Live agent
 * status is not here; the app reads it from Paseo's agent directory.
 */
export const launchRecordSchema = z.object({
  launchId: z.string(),
  /** The note it started from; null for records written before 0.12, which did not keep it. */
  itemId: z.string().nullable(),
  stage: launchReceiptSchema.shape.stage,
  workspaceId: z.string().nullable(), agentId: z.string().nullable(),
  error: z.string().nullable(),
  /** When it started (the record's file time for records written before 0.12). */
  at: z.string(),
});
/** An agent a note started, as the agent directory lists it (archived ones included): found by its note label. */
export const launchAgentSchema = z.object({
  agentId: z.string(), launchId: z.string().nullable(), workspaceId: z.string().nullable(),
  title: z.string().nullable(), provider: z.string(), status: z.string(),
  archivedAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
/**
 * Launch records. Without `itemId`: every note's records, newest first, with a revision; sending it back answers
 * `unchanged` while no record changed. With `itemId`: that note's records plus the agents labelled with it, archived
 * ones included (one directory read; never a timeline).
 */
export const launchesRpc = defineRpc({
  name: "project-notes.launches",
  input: z.object({ revision: z.string().max(128).optional(), itemId: z.string().uuid().optional() }),
  output: z.union([
    z.object({ unchanged: z.literal(true), revision: z.string() }),
    z.object({ unchanged: z.literal(false).optional(), revision: z.string(), records: z.array(launchRecordSchema), agents: z.array(launchAgentSchema).optional() }),
  ]),
});
export type LaunchRecord = z.infer<typeof launchRecordSchema>;
export type LaunchAgent = z.infer<typeof launchAgentSchema>;
export type LaunchesUpdate = z.infer<typeof launchesRpc.output>;
export type LaunchOptions = z.infer<typeof launchOptionsRpc.output>;
export type LaunchOptionsInput = z.infer<typeof launchOptionsRpc.input>;
export type LaunchProvider = z.infer<typeof providerSchema>;
export type LaunchInput = z.infer<typeof launchInputSchema>;
export type LaunchReceipt = z.infer<typeof launchReceiptSchema>;
