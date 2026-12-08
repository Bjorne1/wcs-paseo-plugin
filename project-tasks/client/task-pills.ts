import type { PluginButton, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { launchedTaskRpc, type LaunchedTask, type LaunchTaskLink } from "../shared/launch-task";
import { noteDisplayTitle, type BoardItem } from "../shared/schema";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import { TASK_UNDO_MS, boardRequestId, completionUndo, type TaskUndo, type TaskUpdates, type TaskWrite } from "./task-updates";

type Entry = {
  link: LaunchTaskLink;
  workspaceId: string;
  projectId?: string;
  task: LaunchedTask | null;
  pill?: PluginButtonRegistration;
  undo?: TaskUndo;
  undoTimer?: ReturnType<typeof setTimeout>;
  busy?: boolean;
};

export function contributeTaskPills(client: PluginClientContext, directory: AgentDirectory, updates: TaskUpdates, write: TaskWrite, onLanguageChange: (refresh: () => void) => () => void) {
  if (typeof client.addComposerPill !== "function") return () => {};
  const entries = new Map<string, Entry>();
  const current = (entry: Entry) => entries.get(entry.link.agentId) === entry;

  function clearUndo(entry: Entry) {
    clearTimeout(entry.undoTimer);
    entry.undo = undefined;
    entry.undoTimer = undefined;
  }

  async function press(entry: Entry, undo: TaskUndo | undefined) {
    if (!current(entry) || entry.busy || entry.undo !== undo) return;
    entry.busy = true;
    try {
      const task = await client.rpc(launchedTaskRpc, entry.link);
      if (!current(entry)) return;
      setTask(entry, task);
      if (!task) throw new Error(t("boot.taskUnavailable"));
      if (undo && (task.status !== "done" || task.revision !== undo.revision || task.projectId !== undo.projectId)) throw new Error(t("boot.taskChanged"));
      if (!undo && task.status === "done") return;
      const result = await write({
        projectId: task.projectId, requestId: boardRequestId(),
        operation: { type: "update", id: task.id, expectedRevision: task.revision, fields: { status: undo?.status ?? "done" } },
      });
      if (!undo && current(entry)) {
        entry.undo = completionUndo(task, result.board) ?? undefined;
        if (entry.undo) entry.undoTimer = setTimeout(() => { clearUndo(entry); draw(entry); }, TASK_UNDO_MS);
      }
      updates.publish(result.board);
    } finally {
      entry.busy = false;
    }
  }

  function draw(entry: Entry) {
    const { task, undo } = entry;
    if (!task || (task.status === "done" && !undo)) {
      entry.pill?.remove();
      entry.pill = undefined;
      return;
    }
    const button: PluginButton = {
      title: t(undo ? "boot.undoTaskCompletionTitle" : "boot.completeTaskTitle", { title: task.title }),
      label: t(undo ? "boot.undoTaskCompletion" : "boot.completeTask"),
      icon: undo ? "Undo2" : "Check",
      behavior: { kind: "action", onPress: () => press(entry, undo) },
    };
    if (entry.pill) entry.pill.update(button);
    else entry.pill = client.addComposerPill({ id: "complete-task", workspaceId: entry.workspaceId, agentId: entry.link.agentId, button });
  }

  function setTask(entry: Entry, task: LaunchedTask | null) {
    if (entry.undo && (task?.status !== "done" || task.revision !== entry.undo.revision || task.projectId !== entry.undo.projectId)) clearUndo(entry);
    entry.task = task;
    entry.projectId = task?.projectId ?? entry.projectId;
    draw(entry);
  }

  function remove(agentId: string) {
    const entry = entries.get(agentId);
    if (!entry) return;
    entries.delete(agentId);
    clearUndo(entry);
    entry.pill?.remove();
  }

  function sync(agentId: string) {
    const agent = directory.get(agentId);
    const link = launchedTaskRpc.input.safeParse({ agentId, launchId: agent?.launchId, itemId: agent?.itemId });
    if (!link.success || !agent?.workspaceId) { remove(agentId); return; }
    const previous = entries.get(agentId);
    if (previous?.workspaceId === agent.workspaceId && previous.link.launchId === link.data.launchId && previous.link.itemId === link.data.itemId) return;
    remove(agentId);
    const entry: Entry = { link: link.data, workspaceId: agent.workspaceId, task: null };
    entries.set(agentId, entry);
    void client.rpc(launchedTaskRpc, entry.link).then(task => {
      if (current(entry)) setTask(entry, task);
    }).catch((error: unknown) => {
      if (current(entry)) console.warn("[project-tasks] Could not read the task linked to this agent", error);
    });
  }

  const stopUpdates = updates.subscribe(board => {
    let byId: Map<string, BoardItem> | undefined;
    for (const entry of entries.values()) {
      if (entry.projectId !== board.projectId) continue;
      if (entries.size > 1) byId ??= new Map(board.items.map(item => [item.id, item]));
      const item = byId ? byId.get(entry.link.itemId) : board.items.find(candidate => candidate.id === entry.link.itemId);
      const task = item?.kind === "task" && item.deletedAt === null ? { id: item.id, projectId: item.projectId, revision: item.revision, status: item.status, title: noteDisplayTitle(item) } : null;
      if (entry.busy || entry.task?.revision !== task?.revision || entry.task?.status !== task?.status || entry.task?.title !== task?.title) setTask(entry, task);
    }
  });
  const stopLanguage = onLanguageChange(() => { for (const entry of entries.values()) draw(entry); });
  const syncAll = () => { for (const agentId of new Set([...entries.keys(), ...directory.list().map(agent => agent.id)])) sync(agentId); };
  const stopDirectory = directory.subscribe(changed => { if (changed) changed.forEach(sync); else syncAll(); });
  syncAll();
  return () => {
    stopDirectory(); stopLanguage(); stopUpdates();
    for (const agentId of entries.keys()) remove(agentId);
  };
}
