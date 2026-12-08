import type { BoardItem, BoardSnapshot, WriteBoardInput } from "../shared/schema";

export const TASK_UNDO_MS = 10_000;
let requestSequence = 0;
export function boardRequestId() {
  return `notes-${Date.now().toString(36)}-${(++requestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export type TaskUndo = {
  id: string;
  projectId: string;
  revision: number;
  status: "todo" | "doing";
};
export type TaskWrite = (input: WriteBoardInput) => Promise<{ board: BoardSnapshot; itemId: string; replayed: boolean }>;

export function completionUndo(before: Pick<BoardItem, "id" | "projectId" | "status" | "revision">, board: BoardSnapshot): TaskUndo | null {
  if (before.status === "done" || before.projectId !== board.projectId) return null;
  const task = board.items.find(item => item.id === before.id);
  if (task?.kind !== "task" || task.deletedAt !== null || task.status !== "done" || task.revision !== before.revision + 1) return null;
  return { id: task.id, projectId: task.projectId, revision: task.revision, status: before.status };
}

export function createTaskUpdates() {
  const listeners = new Set<(board: BoardSnapshot) => void>();
  return {
    subscribe(listener: (board: BoardSnapshot) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(board: BoardSnapshot) { for (const listener of listeners) listener(board); },
  };
}

export type TaskUpdates = ReturnType<typeof createTaskUpdates>;
