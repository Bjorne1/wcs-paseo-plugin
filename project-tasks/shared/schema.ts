import { t } from "./text";
import { z } from "zod";

/**
 * Board data shapes, shared by the plugin, its RPC contracts (shared/board.ts) and the CLI (server/cli.ts).
 * Zod and pure text helpers: the CLI builds with production dependencies, without the Paseo SDK.
 */
export const INBOX_PROJECT_ID = "__inbox__";
/** The inbox has no folder. Where a project shows its path, the inbox shows this, in the RPCs, the dashboard and the CLI. */
// i18n-ignore: Legacy exported fixture kept for tests and consumers; production display uses getInboxDescription().
export const INBOX_DESCRIPTION = "暂不归入项目的想法";
export const getInboxDescription = () => t("schema.inboxDescription");
/** Longest note body, in UTF-16 code units (what `string.length` and zod count). */
export const BODY_MAX_LENGTH = 32000;
/** Largest board file. Writes beyond it are refused; a board file over it (edited by hand) is left out of the overview. */
export const BOARD_FILE_LIMIT_BYTES = 32 * 1024 * 1024;
/**
 * Most board bytes one overview reply carries. The reply is one WebSocket frame, about the size of the boards it carries;
 * over the relay it travels as base64 ciphertext (4/3 of that), and the host closes a client's socket once its outbound
 * queue would pass 64 MiB. 32 MiB of boards is about 43 MiB there, which leaves room for the rest of the traffic.
 */
export const OVERVIEW_LIMIT_BYTES = 32 * 1024 * 1024;
export const kindSchema = z.enum(["task", "prompt", "idea"]);
export const statusSchema = z.enum(["todo", "doing", "done"]);
export const taskPlacementSchema = z.enum(["top", "bottom"]);
const taskOrderSchema = z.object({
  key: z.string().regex(/^[0-9a-z]{1,64}$/),
  offset: z.string().regex(/^[0-9a-z]*[1-9a-z]$/),
});
const noteFields = z.object({
  kind: kindSchema,
  title: z.string().trim().max(160),
  body: z.string().max(BODY_MAX_LENGTH),
  status: statusSchema,
  priority: z.enum(["normal", "high"]),
  pinned: z.boolean(),
});

export function noteContentError({ kind, title, body }: Pick<NoteFields, "kind" | "title" | "body">) {
  if (title.trim()) return;
  if (kind !== "task") return "schema.titleRequired";
  if (!body.trim()) return "schema.taskContentRequired";
}

export function noteDisplayTitle({ title, body }: Pick<NoteFields, "title" | "body">) {
  return title.trim() || body.trim().split(/\r?\n/, 1)[0]?.slice(0, 160).trim() || t("schema.untitledTask");
}

function validateNoteContent(fields: Pick<NoteFields, "kind" | "title" | "body">, ctx: z.RefinementCtx) {
  const error = noteContentError(fields);
  if (error) ctx.addIssue({ code: "custom", path: ["title"], message: t(error) });
}

export const fieldsSchema = noteFields.superRefine(validateNoteContent);
const createFieldsSchema = noteFields.extend({ title: noteFields.shape.title.default("") }).superRefine(validateNoteContent);
export const notePatchSchema = noteFields.partial();
export const noteVersionSchema = fieldsSchema.safeExtend({
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});
export const itemSchema = fieldsSchema.safeExtend({
  id: z.string().uuid(),
  projectId: z.string().min(1).max(512),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
  historyCount: z.number().int().nonnegative().optional(),
  taskOrder: taskOrderSchema.optional(),
  completedAt: z.string().optional(),
});
export const boardTokenSchema = z.string().regex(/^[0-9a-f]{16}$/);
export const snapshotSchema = z.object({
  projectId: z.string(),
  revision: z.number().int().nonnegative(),
  items: z.array(itemSchema),
  /** Hash of the persisted bytes represented by a dashboard or task-write reply. */
  token: boardTokenSchema.optional(),
});
export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  retired: z.boolean().optional(),
});
/**
 * A board the overview left out instead of failing: `file` when the board alone is over BOARD_FILE_LIMIT_BYTES, `total`
 * when it would push the reply past OVERVIEW_LIMIT_BYTES (it still reads and writes on its own). `projectId` is null when
 * the plugin cannot tell whose board it is (a removed project whose board it never read).
 */
export const unavailableBoardSchema = z.object({
  projectId: z.string().nullable(),
  bytes: z.number().int().nonnegative(),
  reason: z.enum(["file", "total"]),
});
export const dashboardSchema = z.object({
  projects: z.array(projectSchema),
  retiredProjectIds: z.array(z.string()).optional(),
  boards: z.array(snapshotSchema),
  unavailable: z.array(unavailableBoardSchema).optional(),
});
/**
 * `revision` is a content hash of the whole dashboard. Sending the last one back returns
 * `{ unchanged: true }` when nothing changed, or only the boards (and project list) that
 * changed since that revision. An unknown revision gets the full dashboard. Every reply
 * with data carries the full `unavailable` list; older servers leave it out.
 */
export const dashboardUpdateSchema = z.union([
  z.object({ unchanged: z.literal(true), revision: z.string() }),
  dashboardSchema.partial({ projects: true }).extend({
    unchanged: z.literal(false).optional(), revision: z.string().optional(),
    mode: z.enum(["full", "delta"]).optional(), baseRevision: z.string().optional(),
    removedProjectIds: z.array(z.string()).optional(),
  }),
]);
export const writeBoardInputSchema = z.object({
  projectId: z.string().min(1).max(512),
  requestId: z.string().min(8).max(160),
  operation: z.discriminatedUnion("type", [
    z.object({ type: z.literal("create"), fields: createFieldsSchema, taskPlacement: taskPlacementSchema.optional() }),
    z.object({
      type: z.literal("update"), id: z.string().uuid(), expectedRevision: z.number().int().positive(),
      fields: notePatchSchema,
      taskOrder: taskOrderSchema.optional(),
    }),
    z.object({ type: z.literal("delete"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("restore"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("purge"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("emptyTrash"), expectedRevision: z.number().int().nonnegative() }),
    z.object({ type: z.literal("repairHistory"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("restoreVersion"), id: z.string().uuid(), expectedRevision: z.number().int().positive(), revision: z.number().int().positive() }),
  ]),
});
export type NoteVersion = z.infer<typeof noteVersionSchema>;
export type NoteKind = z.infer<typeof kindSchema>;
export type TaskStatus = z.infer<typeof statusSchema>;
export type TaskPlacement = z.infer<typeof taskPlacementSchema>;
export type TaskOrder = z.infer<typeof taskOrderSchema>;
export type NoteFields = z.infer<typeof fieldsSchema>;
export type BoardItem = z.infer<typeof itemSchema>;
export type BoardSnapshot = z.infer<typeof snapshotSchema>;
export type BoardProject = z.infer<typeof projectSchema>;
export type DashboardSnapshot = z.infer<typeof dashboardSchema>;
export type DashboardUpdate = z.infer<typeof dashboardUpdateSchema>;
export type UnavailableBoard = z.infer<typeof unavailableBoardSchema>;
export type WriteBoardInput = z.infer<typeof writeBoardInputSchema>;
