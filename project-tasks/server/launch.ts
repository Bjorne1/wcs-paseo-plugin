import { t } from "../shared/text";
import { ITEM_LABEL, LAUNCH_LABEL, PLUGIN_ID } from "../shared/plugin-id";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { launchInputSchema, launchReceiptSchema, type LaunchAgent, type LaunchInput, type LaunchOptions, type LaunchOptionsInput, type LaunchProvider, type LaunchReceipt, type LaunchRecord, type WorkspaceChoice } from "../shared/launch";
import type { LaunchedTask, LaunchTaskLink } from "../shared/launch-task";
import { noteDisplayTitle } from "../shared/schema";
import { ProjectDirectory, withTimeout, type PaseoProject } from "./dashboard";
import { BoardStore, defaultStorageRoot, mapLimit, statKey, syncDirectory } from "./store";

type Paseo = PluginHandlerContext["paseo"];
const journalSchema = launchReceiptSchema.omit({ replayed: true }).extend({
  inputHash: z.string(), projectId: launchInputSchema.shape.projectId.optional(), isolation: launchInputSchema.shape.isolation.optional(),
  targetWorkspaceId: launchInputSchema.shape.workspaceId, startedAt: z.string().optional(),
  // Since 0.12: the note it started from and when, for the status on task cards. Older records lack them.
  itemId: launchInputSchema.shape.itemId.optional(), sourceProjectId: launchInputSchema.shape.sourceProjectId.optional(), createdAt: z.string().max(40).optional(),
});
type Journal = z.infer<typeof journalSchema>;
type WorkspaceHandle = ReturnType<Paseo["workspaces"]["ref"]>;
type Workspace = NonNullable<Awaited<ReturnType<WorkspaceHandle["refresh"]>>>;
type Prepared = { project: LaunchOptions["projects"][number]; workspace: WorkspaceHandle | null; featureValues?: Record<string, unknown> };
type ScannedLaunch = { record: LaunchRecord; projectId?: string; targetWorkspaceId?: string; startedAt?: string };
const message = (e: unknown) => e instanceof Error ? e.message : t("serverLaunch.operationFailed");
/**
 * Provider and launch errors come from the daemon and the providers as they are. The dialog shows them in full and every
 * connected app can read them, so a stack trace or a dumped request stays bounded; 500 characters still fit any diagnosis.
 */
const MAX_ERROR_CHARS = 500;
function clip(text: string, max = MAX_ERROR_CHARS): string {
  const chars = Array.from(text); // code points: never split a surrogate pair
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}
/** Per-call timeouts that together stay inside the host's 30 s plugin RPC limit. */
function budget(totalMs: number) { const end = Date.now() + totalMs; return (maxMs: number) => Math.max(1, Math.min(maxMs, end - Date.now())); }

function absoluteDirectory(value: string) {
  if (!path.isAbsolute(value)) throw new Error(t("serverLaunch.absolutePathRequired"));
  return value;
}

function activeWorkspace(workspace: Workspace, projectId: string) {
  return workspace.projectId === projectId && !workspace.archivingAt && !("archivedAt" in workspace && workspace.archivedAt);
}

async function listActiveWorkspaces(paseo: Paseo, projectId: string): Promise<LaunchOptions["workspaces"]> {
  const remaining = budget(10_000);
  const workspaces: LaunchOptions["workspaces"] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const result = await withTimeout(paseo.workspaces.list({
      filter: { projectId }, page: { limit: 100, ...(cursor ? { cursor } : {}) },
    }), remaining(5_000), t("serverLaunch.workspaceLookupTimeout"));
    for (const workspace of result.entries) {
      if (!activeWorkspace(workspace, projectId)) continue;
      const reference = paseo.workspaces.ref(workspace);
      if (reference.directory) workspaces.push({ id: workspace.id, name: workspace.title || workspace.name, path: reference.directory });
    }
    if (!result.pageInfo.hasMore) return workspaces;
    cursor = result.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor) || remaining(5_000) <= 1) throw new Error(t("serverLaunch.workspaceLookupTimeout"));
    cursors.add(cursor);
  }
}

const launchSuffix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
/** Launch records are a few hundred bytes; anything far larger is not one of ours and is skipped. */
const MAX_JOURNAL_BYTES = 64 * 1024;
/** The board-wide list carries at most this many records, newest first. */
const MAX_LISTED_RECORDS = 500;
const JOURNAL_READ_CONCURRENCY = 16;
const JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
const PENDING_STAGES = new Set<LaunchReceipt["stage"]>(["prepared", "creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending"]);
const terminal = (stage: LaunchReceipt["stage"]) => stage === "started" || stage === "rejected" || stage === "uncertain";

export async function loadLaunchProviders(paseo: Paseo, cwd?: string): Promise<LaunchProvider[]> {
  const left = budget(24_000);
  const options = cwd ? { cwd: absoluteDirectory(cwd) } : {};
  const timedOut = t("serverLaunch.optionsTimeout");
  let catalog = await withTimeout(paseo.providers.snapshot(options), left(9_000), timedOut);
  if (!catalog.entries.some(p => p.enabled !== false && p.status === "ready")) {
    const waitMs = Math.max(1, left(8_000) - 500);
    catalog = await withTimeout(paseo.providers.waitForReady({ ...options, timeoutMs: waitMs }), waitMs + 500, timedOut)
      .catch(() => withTimeout(paseo.providers.snapshot(options), left(5_000), timedOut));
  }
  return catalog.entries.filter(p => p.enabled !== false).map(p => {
    const models = (p.models ?? []).filter(m => m.isSelectable !== false).map(m => ({
      id: m.id, label: m.label || m.id, isDefault: Boolean(m.isDefault),
      thinkingOptions: (m.thinkingOptions ?? []).map(o => ({ id: o.id, label: o.label })),
      defaultThinkingOptionId: m.defaultThinkingOptionId ?? m.thinkingOptions?.find(o => o.isDefault)?.id ?? null,
    }));
    // The SDK requires provider/model; the daemon normalizes "default" to the provider's configured model.
    if (p.status === "ready" && !models.length) models.push({ id: "default", label: t("serverLaunch.defaultModel"), isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null });
    return {
      id: p.provider, label: p.label || p.provider, status: p.status, error: p.error ? clip(p.error) : null, models,
      modes: (p.modes ?? []).map(m => ({ id: m.id, label: m.label })), defaultModeId: p.defaultModeId ?? null,
    };
  });
}

function launchProject(p: PaseoProject) {
  return { id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath, kind: p.projectKind };
}
async function agentProfiles(paseo: Paseo) {
  const { config } = await withTimeout(paseo.config.get(), 6_000, t("serverLaunch.optionsTimeout"));
  return config.agentProfiles ?? [];
}

/** A launch is asynchronous, journaled before mutations, and never blindly retried. */
export class LaunchService {
  private accepting = new Map<string, Promise<LaunchReceipt>>();
  private active = new Map<string, { record: Journal; done: Promise<void>; finished: AbortSignal }>();
  private stopping = false;
  constructor(private readonly boards: BoardStore, private readonly projects = new ProjectDirectory(), private readonly root = path.join(defaultStorageRoot(), "..", "launches")) {}

  async options(paseo: Paseo, input: LaunchOptionsInput) {
    const history = this.previousWorkspace(input.projectId);
    const [options, previous] = await Promise.all([this.catalog(paseo, input, history), history]);
    return { ...options, previous };
  }
  private async catalog(paseo: Paseo, input: LaunchOptionsInput, history: Promise<WorkspaceChoice>) {
    const projects = (await this.projects.list(paseo)).map(launchProject);
    const project = projects.find(p => p.id === input.projectId) ?? null;
    if (!project) return { projects, project, workspaces: [], profiles: [], providers: [] };
    const previous = input.usePreviousWorkspace || (input.existingWorkspace && !input.workspaceId) ? await history : null;
    const reuse = input.usePreviousWorkspace ? previous?.mode === "existing" : input.existingWorkspace;
    const list = reuse ? listActiveWorkspaces(paseo, project.id) : Promise.resolve([]);
    const selectedId = reuse ? input.workspaceId ?? previous?.workspaceId : null;
    const [workspaces, providers, profiles] = await Promise.all([
      list,
      selectedId ? list.then(rows => loadLaunchProviders(paseo, rows.find(w => w.id === selectedId)?.path ?? project.path)) : loadLaunchProviders(paseo, project.path),
      agentProfiles(paseo),
    ]);
    // Only display fields of profiles cross the RPC boundary.
    return { projects, project, workspaces, providers, profiles: profiles.map(p => ({
      id: p.id, name: p.name, provider: p.provider, model: p.model ?? null,
      modeId: p.modeId ?? null, thinkingOptionId: p.thinkingOptionId ?? null,
    })) };
  }

  private file(id: string) {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error(t("serverLaunch.invalidId"));
    return path.join(this.root, id + ".json");
  }
  private async read(id: string): Promise<Journal | null> {
    try { return journalSchema.parse(JSON.parse(await readFile(this.file(id), "utf8"))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error(t("serverLaunch.journalReadFailed")); }
  }

  async task(link: LaunchTaskLink, paseo: Paseo): Promise<LaunchedTask | null> {
    const record = await this.read(link.launchId);
    if (!record || record.launchId !== link.launchId || (record.agentId && record.agentId !== link.agentId) || (record.itemId && record.itemId !== link.itemId)) return null;
    // The directory can announce a new agent before its ID reaches the journal. Older journals have only the agent
    // ID, so those links also need the labels on the agent to identify the original note.
    if (!record.agentId || !record.itemId) {
      const labels = { [LAUNCH_LABEL]: link.launchId, [ITEM_LABEL]: link.itemId };
      const result = await withTimeout(paseo.agents.list({ filter: { labels, includeArchived: true }, page: { limit: 5 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
      if (!result.entries.some(({ agent }) => agent.id === link.agentId && agent.labels?.[LAUNCH_LABEL] === link.launchId && agent.labels?.[ITEM_LABEL] === link.itemId)) return null;
    }
    const boards = record.sourceProjectId ? [await this.boards.read(record.sourceProjectId)] : await this.boards.readAll();
    const matches = boards.flatMap(board => board.items.filter(item => item.id === link.itemId));
    const item = matches.length === 1 ? matches[0] : undefined;
    return item?.kind === "task" && item.deletedAt === null
      ? { projectId: item.projectId, id: item.id, revision: item.revision, status: item.status, title: noteDisplayTitle(item) } : null;
  }

  private async save(record: Journal) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    // A unique temp file: an overlapping writer (e.g. the old process during a reload) must not interleave bytes.
    const target = this.file(record.launchId), tmp = `${target}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      const h = await open(tmp, "wx", 0o600);
      try { await h.writeFile(JSON.stringify(record, null, 2) + "\n"); await h.sync(); }
      finally { await h.close(); }
      await rename(tmp, target); renamed = true;
      await syncDirectory(this.root);
    } finally { if (!renamed) await unlink(tmp).catch(() => {}); }
  }
  private receipt(record: Journal, replayed = false): LaunchReceipt {
    const { inputHash: _hash, projectId: _project, isolation: _isolation, targetWorkspaceId: _target, startedAt: _started, itemId: _item, sourceProjectId: _source, createdAt: _created, ...receipt } = record;
    // Room for the capped cause plus the guidance after it; also caps records written before the cap existed.
    return { ...receipt, error: receipt.error === null ? null : clip(receipt.error, MAX_ERROR_CHARS + 100), replayed };
  }
  private checkAlive() { if (this.stopping) throw new Error(t("serverLaunch.reloading")); }

  async status(id: string, paseo?: Paseo, waitForCompletion = false): Promise<LaunchReceipt | null> {
    let record = await this.read(id);
    const running = this.active.get(id);
    // rename exposes the terminal journal before directory fsync and run cleanup finish. Wait for our own terminal
    // save before returning it or recovering IDs; another process's terminal record must not await our ongoing RPCs.
    if (record && terminal(record.stage) && running && terminal(running.record.stage)) {
      await running.done;
      record = await this.read(id);
    } else if (record && !terminal(record.stage) && running && waitForCompletion) {
      // Wake on the durable terminal commit. Long provider calls still return progress within two seconds.
      try { await sleep(2_000, undefined, { signal: running.finished }); }
      catch (error) { if (!running.finished.aborted) throw error; }
      return this.status(id, paseo);
    }
    if (!record) return null;
    if (record.stage !== "started" && record.stage !== "rejected" && !this.active.has(id) && !this.accepting.has(id)) {
      // Interrupted or an uncertain reply: look up, never create or send, what the daemon already made.
      let lookupComplete = false, agentLookupComplete = Boolean(record.agentId), found: { agentId: string; workspaceId: string | null } | null = null;
      let workspaceId = record.workspaceId, projectId = record.projectId, isolation = record.isolation;
      if (paseo && !record.agentId) {
        try {
          found = await this.findAgent(paseo, id);
          workspaceId ??= found?.workspaceId ?? null;
          agentLookupComplete = true;
        } catch { /* A failed lookup is not proof that no resource exists. */ }
      }
      if (paseo && !workspaceId && !found && !record.agentId && !record.targetWorkspaceId && isolation !== "local") {
        try {
          const result = await this.findWorkspace(paseo, id, projectId);
          workspaceId = result.workspace?.id ?? null;
          if (result.workspace) { projectId = result.workspace.projectId; isolation = "worktree"; }
          lookupComplete = agentLookupComplete && result.complete;
        } catch { /* Keep uncertain when a complete read-only scan is unavailable. */ }
      }
      const latest = await this.read(id);
      if (latest && (latest.stage !== record.stage || latest.workspaceId !== record.workspaceId || latest.agentId !== record.agentId)) return this.receipt(latest, true);
      if (record.stage === "prepared" && record.projectId && isolation === "worktree" && lookupComplete && !workspaceId && !found && !record.agentId) {
        const rejected: Journal = { ...record, stage: "rejected", error: t("serverLaunch.interruptedBeforeCreate") };
        await this.save(rejected);
        return this.receipt(rejected, true);
      }
      const recovered: Journal = { ...record, projectId, isolation, workspaceId, agentId: record.agentId ?? found?.agentId ?? null, stage: "uncertain", error: record.stage === "uncertain" ? record.error : t("serverLaunch.interruptedUncertain") };
      // Persist recovered identifiers at every interrupted stage, including a lost workspace.create reply.
      if (found || workspaceId !== record.workspaceId) await this.save(recovered);
      return this.receipt(recovered, true);
    }
    return this.receipt(record, true);
  }
  private async findAgent(paseo: Paseo, id: string): Promise<{ agentId: string; workspaceId: string | null } | null> {
    const result = await withTimeout(paseo.agents.list({ filter: { labels: { [LAUNCH_LABEL]: id }, includeArchived: true }, page: { limit: 5 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
    const agent = result.entries.find(entry => entry.agent.labels?.[LAUNCH_LABEL] === id)?.agent;
    return agent ? { agentId: agent.id, workspaceId: agent.workspaceId ?? null } : null;
  }
  private async findWorkspace(paseo: Paseo, id: string, projectId?: string) {
    const end = Date.now() + 12_000, slug = `notes-${launchSuffix(id)}`;
    let cursor: string | undefined;
    const visited = new Set<string>();
    // query searches name/projectId/id, not worktreeSlug. Old journals lack projectId: scan all pages safely.
    for (let page = 0; page < 100 && Date.now() < end; page++) {
      const result = await withTimeout(paseo.workspaces.list({
        ...(projectId ? { filter: { projectId } } : {}), page: { limit: 100, ...(cursor ? { cursor } : {}) },
      }), Math.min(5_000, end - Date.now()), t("serverLaunch.workspaceLookupTimeout"));
      const workspace = result.entries.find(entry => entry.worktreeSlug === slug && (!projectId || entry.projectId === projectId));
      if (workspace) return { workspace, complete: true };
      if (!result.pageInfo.hasMore) return { workspace: null, complete: true };
      const next = result.pageInfo.nextCursor;
      if (!next || visited.has(next)) break;
      visited.add(next); cursor = next;
    }
    return { workspace: null, complete: false };
  }

  async start(raw: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    const input = launchInputSchema.parse(raw);
    const ongoing = this.accepting.get(input.launchId);
    if (ongoing) {
      await ongoing;
      const stored = await this.read(input.launchId);
      if (!stored || stored.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReused"));
      return this.receipt(stored, true);
    }
    const operation = this.accept(input, paseo);
    this.accepting.set(input.launchId, operation);
    try { return await operation; }
    finally { if (this.accepting.get(input.launchId) === operation) this.accepting.delete(input.launchId); }
  }
  private hash(input: LaunchInput) { return createHash("sha256").update(JSON.stringify(input)).digest("hex"); }

  private async accept(input: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    this.checkAlive();
    const existing = await this.read(input.launchId);
    if (existing) {
      if (existing.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
      return (await this.status(input.launchId, paseo))!;
    }
    const record: Journal = { launchId: input.launchId, inputHash: this.hash(input), projectId: input.projectId, isolation: input.isolation, targetWorkspaceId: input.workspaceId, itemId: input.itemId, sourceProjectId: input.sourceProjectId, createdAt: new Date().toISOString(), stage: "prepared", workspaceId: null, agentId: null, error: null };
    await this.save(record);
    const finished = new AbortController();
    const run = Promise.resolve().then(() => this.run(record, input, paseo));
    this.active.set(input.launchId, { record, done: run, finished: finished.signal });
    void run.finally(() => {
      if (this.active.get(input.launchId)?.done === run) this.active.delete(input.launchId);
      finished.abort();
    });
    return this.receipt(record);
  }

  private async validate(input: LaunchInput, paseo: Paseo): Promise<Prepared> {
    const workspace = input.workspaceId ? paseo.workspaces.ref(input.workspaceId) : null;
    const targetProject = this.projects.list(paseo, true).then(projects => {
      const project = projects.find(p => p.projectId === input.projectId);
      if (!project) throw new Error(t("serverLaunch.projectMissing"));
      if (input.isolation === "worktree" && project.projectKind !== "git") throw new Error(t("serverLaunch.worktreeUnsupported"));
      return launchProject(project);
    });
    const directory = workspace
      ? withTimeout(workspace.refresh(), 5_000, t("serverLaunch.workspaceLookupTimeout")).then(current => {
        if (!current || !activeWorkspace(current, input.projectId) || !workspace.directory) throw new Error(t("serverLaunch.workspaceUnavailable"));
        return workspace.directory;
      })
      : targetProject.then(project => project.path);
    const [board, project, providers, profiles] = await Promise.all([
      this.boards.read(input.sourceProjectId), targetProject,
      directory.then(cwd => loadLaunchProviders(paseo, cwd)), input.profileId ? agentProfiles(paseo) : [],
    ]);
    const note = board.items.find(x => x.id === input.itemId && !x.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    if (input.baseBranch && (input.baseBranch.startsWith("-") || /[\r\n\0]/.test(input.baseBranch))) throw new Error(t("serverLaunch.invalidBranch"));
    const provider = providers.find(p => p.id === input.provider && p.status === "ready");
    if (!provider) throw new Error(t("serverLaunch.providerUnavailable"));
    const model = provider.models.find(m => m.id === input.model);
    if (!model) throw new Error(t("serverLaunch.modelUnavailable"));
    if (input.modeId && !provider.modes.some(m => m.id === input.modeId)) throw new Error(t("serverLaunch.modeUnavailable"));
    if (input.thinkingOptionId && !model.thinkingOptions.some(m => m.id === input.thinkingOptionId)) throw new Error(t("serverLaunch.thinkingUnavailable"));
    const prepared: Prepared = { project, workspace };
    if (input.profileId) {
      const profile = profiles.find(p => p.id === input.profileId);
      if (!profile || profile.provider !== input.provider || (profile.model && profile.model !== input.model) || (profile.modeId ?? null) !== (input.modeId ?? null) || (profile.thinkingOptionId ?? null) !== (input.thinkingOptionId ?? null)) {
        throw new Error(t("serverLaunch.profileChanged"));
      }
      prepared.featureValues = profile.featureValues;
    }
    return prepared;
  }

  private async run(record: Journal, input: LaunchInput, paseo: Paseo): Promise<void> {
    try {
      const prepared = await this.validate(input, paseo);
      this.checkAlive();
      let workspace = prepared.workspace;
      if (!workspace) {
        record.stage = "creating_workspace"; await this.save(record); this.checkAlive();
        const suffix = launchSuffix(input.launchId);
        workspace = await paseo.workspaces.create({
          idempotencyKey: `${PLUGIN_ID}:${input.launchId}:workspace`,
          title: input.title,
          source: input.isolation === "worktree" ? {
            kind: "worktree", projectId: prepared.project.id, cwd: prepared.project.path,
            action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
            ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          } : { kind: "directory", projectId: prepared.project.id, path: prepared.project.path },
        });
      }
      // The daemon owns creation and the first turn under one idempotency key.
      record.workspaceId = workspace.id; record.stage = "creating_agent"; await this.save(record); this.checkAlive();
      let promptStarted = false;
      let savingAgentId: Promise<void> | undefined;
      const agent = await workspace.agents.create({
        idempotencyKey: `${PLUGIN_ID}:${input.launchId}:agent`,
        prompt: input.prompt, clientMessageId: `${PLUGIN_ID}-${input.launchId}`,
        config: {
          provider: `${input.provider}/${input.model}`,
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(prepared.featureValues ? { featureValues: prepared.featureValues } : {}),
        },
        title: input.title, autoArchive: false,
        labels: { [LAUNCH_LABEL]: input.launchId, [ITEM_LABEL]: input.itemId },
        onEvent: event => {
          // "accepted" already reserves an ID. Only a provisioned agent has a snapshot.
          if (event.phase === "agent_ready" && event.agent && !record.agentId) {
            record.stage = "sending";
            savingAgentId = this.save({ ...record, agentId: event.agent.id });
            // The daemon can start the turn while this write syncs. Its error is joined before the terminal save.
            void savingAgentId.catch(() => {});
          }
          if (event.agent) record.agentId = event.agent.id;
          if (event.phase === "prompt_started") promptStarted = true;
        },
      }).finally(() => savingAgentId);
      record.agentId = agent.id;
      // A create can complete with an idle agent even when the provider refused the first turn.
      if (!promptStarted) {
        // A second observer may receive only the daemon's completed replay.
        const saved = await this.read(input.launchId);
        if (saved?.stage === "started" && saved.agentId === agent.id && saved.inputHash === record.inputHash) return;
        throw new Error(agent.lastError || t("serverLaunch.promptUnconfirmed"));
      }
      record.startedAt = new Date().toISOString();
      try { await this.boards.markTaskStarted(input.sourceProjectId, input.itemId, input.launchId); }
      catch (error) { record.error = t("serverLaunch.boardStatusFailed", { cause: clip(message(error), 350) }); }
      record.stage = "started"; await this.save(record);
    } catch (e) {
      const noMutation = record.stage === "prepared";
      record.stage = noMutation ? "rejected" : "uncertain";
      const failure = noMutation ? "serverLaunch.failedBeforeCreate" : "serverLaunch.failedUncertain";
      // The receipt keeps its 600-character bound. Longer translations get room by trimming the cause first.
      const guidanceLength = Array.from(t(failure, { cause: "" })).length;
      const cause = clip(message(e), Math.max(1, Math.min(MAX_ERROR_CHARS, MAX_ERROR_CHARS + 100 - guidanceLength)));
      record.error = t(failure, { cause });
      try { await this.save(record); } catch { /* A prior durable stage still prevents automatic replay after restart. */ }
    }
  }
  /**
   * Launch records for task cards (every note, newest first) or one note's detail (`itemId`). Reads only this plugin's
   * own small record files: regular files, no symbolic links, at most 64 KiB, parsed again only after they change. The
   * revision covers what the list shows, so polling it answers `unchanged` cheaply. With `itemId` and a daemon, the
   * note's agents come from the agent directory by their note label (archived ones too), which also finds launches
   * whose records predate the note id. Never reads a timeline, so it wakes no unloaded agent.
   */
  async records(options: { itemId?: string; paseo?: Paseo } = {}): Promise<{ revision: string; records: LaunchRecord[]; agents?: LaunchAgent[] }> {
    const [scanned, agents] = await Promise.all([
      this.scanRecords(),
      options.itemId && options.paseo ? this.itemAgents(options.paseo, options.itemId) : [],
    ]);
    // A launch this process no longer runs (a reload or crash cut it short) is uncertain, as status() would report it.
    const records = scanned.map(({ record }) => PENDING_STAGES.has(record.stage) && !this.active.has(record.launchId) && !this.accepting.has(record.launchId) ? { ...record, stage: "uncertain" as const } : record);
    const revision = createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
    if (!options.itemId) return { revision, records: records.filter(record => record.itemId !== null).slice(0, MAX_LISTED_RECORDS) };
    const launched = new Set(agents.flatMap(agent => agent.launchId ? [agent.launchId] : []));
    return { revision, records: records.filter(record => record.itemId === options.itemId || (record.itemId === null && launched.has(record.launchId))), agents };
  }
  private async previousWorkspace(projectId?: string): Promise<WorkspaceChoice> {
    let latest: ScannedLaunch | undefined, forProject: ScannedLaunch | undefined;
    for (const entry of await this.scanRecords()) {
      if (entry.record.stage !== "started" || entry.record.workspaceId === null) continue;
      const at = entry.startedAt ?? entry.record.at;
      if (!latest || at.localeCompare(latest.startedAt ?? latest.record.at) > 0) latest = entry;
      if (projectId && entry.projectId === projectId && (!forProject || at.localeCompare(forProject.startedAt ?? forProject.record.at) > 0)) forProject = entry;
    }
    return { mode: latest?.targetWorkspaceId ? "existing" : "new", workspaceId: forProject?.record.workspaceId ?? null };
  }

  private scanned = new Map<string, { key: string; launch: ScannedLaunch | null }>();
  private async scanRecords(): Promise<ScannedLaunch[]> {
    let names: string[];
    try { names = (await readdir(this.root)).filter(name => JOURNAL_FILE.test(name)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") names = []; else throw e; }
    const seen = new Set(names);
    for (const name of this.scanned.keys()) if (!seen.has(name)) this.scanned.delete(name);
    const records = await mapLimit(names, JOURNAL_READ_CONCURRENCY, name => this.scanOne(name));
    return records.filter((record): record is ScannedLaunch => record !== null)
      .sort((a, b) => b.record.at.localeCompare(a.record.at) || a.record.launchId.localeCompare(b.record.launchId));
  }
  private async scanOne(name: string): Promise<ScannedLaunch | null> {
    const file = path.join(this.root, name);
    let handle;
    try {
      const info = await lstat(file, { bigint: true });
      if (!info.isFile() || info.size > MAX_JOURNAL_BYTES) { this.scanned.delete(name); return null; }
      const cached = this.scanned.get(name);
      if (cached?.key === statKey(info)) return cached.launch;
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    catch { this.scanned.delete(name); return null; }
    try {
      // A concurrent writer can replace the journal between the path check and the open.
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.size > MAX_JOURNAL_BYTES) { this.scanned.delete(name); return null; }
      const key = statKey(info), cached = this.scanned.get(name);
      if (cached?.key === key) return cached.launch;
      let launch: ScannedLaunch | null = null;
      try {
        const journal = journalSchema.parse(JSON.parse(await handle.readFile("utf8")));
        if (`${journal.launchId}.json` === name) {
          const record = { launchId: journal.launchId, itemId: journal.itemId ?? null, stage: journal.stage, workspaceId: journal.workspaceId, agentId: journal.agentId,
            error: journal.error === null ? null : clip(journal.error, MAX_ERROR_CHARS + 100), at: journal.createdAt ?? info.mtime.toISOString() };
          launch = { record, projectId: journal.projectId, targetWorkspaceId: journal.targetWorkspaceId, startedAt: journal.startedAt };
        }
      } catch { /* Not a launch record (or half written by an older version): leave it out. */ }
      this.scanned.set(name, { key, launch });
      return launch;
    } finally { await handle.close(); }
  }
  private async itemAgents(paseo: Paseo, itemId: string): Promise<LaunchAgent[]> {
    const result = await withTimeout(paseo.agents.list({ filter: { labels: { [ITEM_LABEL]: itemId }, includeArchived: true }, page: { limit: 50 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
    return result.entries.filter(entry => entry.agent.labels?.[ITEM_LABEL] === itemId).map(({ agent }) => ({
      agentId: agent.id, launchId: agent.labels?.[LAUNCH_LABEL] ?? null, workspaceId: agent.workspaceId ?? null, title: agent.title ?? null,
      provider: agent.provider, status: agent.status, archivedAt: agent.archivedAt ?? null, createdAt: agent.createdAt, updatedAt: agent.updatedAt,
    }));
  }
  async stop() {
    this.stopping = true;
    // Acceptance may still be writing prepared; wait for it to register its run before draining runs.
    await Promise.allSettled([...this.accepting.values()]);
    await Promise.allSettled([...this.active.values()].map(run => run.done));
  }
}
