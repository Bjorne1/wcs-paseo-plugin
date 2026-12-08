import type { BoardItem, TaskOrder, TaskPlacement } from "./schema";

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
const MIDDLE = "i";
const MAX_DATE_MS = 8_640_000_000_000_000;
type TaskOrderItem = Pick<BoardItem, "id" | "kind" | "status" | "pinned" | "priority" | "updatedAt" | "taskOrder" | "completedAt">;

function timeKey(iso: string, newestFirst: boolean) {
  const time = Date.parse(iso) || 0;
  const negative = time < 0;
  const half = negative === newestFirst ? "1" : "0";
  const value = newestFirst ? (negative ? -time : MAX_DATE_MS - time) : (negative ? MAX_DATE_MS + time : time);
  return half + String(value).padStart(16, "0");
}

const uuidKey = (id: string) => id.replace(/-/g, "").toLowerCase();
const lexical = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function taskOrderFor(item: TaskOrderItem): TaskOrder {
  // Old boards start in the order already shown by the UI. The first write freezes it before an edit changes its inputs.
  return item.taskOrder ?? {
    key: `1${item.priority === "high" ? "0" : "1"}${timeKey(item.updatedAt, true)}${uuidKey(item.id)}`,
    offset: MIDDLE,
  };
}

export function compareTasks(a: TaskOrderItem, b: TaskOrderItem) {
  if (a.status === "done" && b.status === "done") {
    const byCompletion = lexical(b.completedAt ?? "", a.completedAt ?? "");
    if (byCompletion) return byCompletion;
  }
  const byPin = Number(b.pinned) - Number(a.pinned);
  if (byPin) return byPin;
  const left = taskOrderFor(a), right = taskOrderFor(b);
  return lexical(left.key, right.key) || lexical(left.offset, right.offset) || lexical(a.id, b.id);
}

/** Find a fractional offset between two entries in the same key, with room for concurrent inserts. */
function offsetBetween(lower: string, upper: string | undefined, itemId: string) {
  let result = "";
  for (let i = 0; ; i++) {
    const low = DIGITS.indexOf(lower[i] ?? "0");
    const high = upper === undefined ? DIGITS.length : DIGITS.indexOf(upper[i] ?? "0");
    if (high - low > 1) return result + DIGITS[Math.floor((low + high) / 2)] + uuidKey(itemId) + "1";
    result += DIGITS[low];
    if (low < high) upper = undefined;
  }
}

export function taskOrderBetween(item: TaskOrderItem, previous?: TaskOrderItem, next?: TaskOrderItem): TaskOrder {
  const lower = previous ? taskOrderFor(previous) : undefined;
  const upper = next ? taskOrderFor(next) : undefined;
  // A move uses an existing key, so future top/bottom inserts can still go outside all moves.
  const key = lower?.key ?? upper?.key;
  if (!key) return taskOrderFor(item);
  const start = lower?.offset ?? "";
  const end = upper?.key === key && start < upper.offset ? upper.offset : undefined;
  return { key, offset: offsetBetween(start, end, item.id) };
}

export function taskMetadata(item: TaskOrderItem, previous?: TaskOrderItem, order?: TaskOrder, placement: TaskPlacement = "top") {
  if (item.kind !== "task") return { taskOrder: undefined, completedAt: undefined };
  const newestFirst = item.pinned || placement === "top";
  const taskOrder = order ?? (previous?.kind === "task" ? taskOrderFor(previous) : {
    key: `${newestFirst ? "0" : "2"}${timeKey(item.updatedAt, newestFirst)}${uuidKey(item.id)}`,
    offset: MIDDLE,
  });
  const completedAt = item.status === "done"
    ? previous?.kind === "task" && previous.status === "done" ? previous.completedAt : item.updatedAt
    : undefined;
  return { taskOrder, completedAt };
}
