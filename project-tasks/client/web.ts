import { Platform } from "react-native";
import { PLUGIN_ID } from "../shared/plugin-id";

// Paseo 0.11 has no draft API. Keep the private DOM convention isolated and fail back to copying.
type ComposerInput = {
  value: string; disabled: boolean; readOnly: boolean; isConnected: boolean;
  getClientRects(): { length: number };
  dispatchEvent(event: unknown): boolean;
  ownerDocument: { defaultView?: { HTMLTextAreaElement?: { prototype: object }; Event?: new (name: string, options: { bubbles: boolean }) => unknown } | null };
};
export type ComposerDraft = { read(): string | null; fill(text: string, previous: string, mode: "replace" | "append"): ComposerUndo | null };
export type ComposerUndo = { undo(): boolean };

/** Only one visible input is safe: never guess which agent owns a split-pane composer. */
export function findComposerDraft(): ComposerDraft | null {
  if (Platform.OS !== "web") return null;
  const document = (globalThis as { document?: { querySelectorAll(selector: string): ArrayLike<ComposerInput> } }).document;
  if (!document) return null;
  const visible = () => Array.from(document.querySelectorAll("textarea[data-composer-input]")).filter(input => input.isConnected && !input.disabled && !input.readOnly && input.getClientRects().length > 0);
  const candidates = visible();
  if (candidates.length !== 1) return null;
  const input = candidates[0]!;
  const view = input.ownerDocument.defaultView;
  const setter = view?.HTMLTextAreaElement && Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter || !view?.Event) return null;
  const valid = () => Platform.OS === "web" && visible().length === 1 && visible()[0] === input;
  const write = (text: string) => { setter.call(input, text); input.dispatchEvent(new view.Event!("input", { bubbles: true })); };
  return {
    read: () => valid() ? input.value : null,
    fill(text, previous, mode) {
      if (!valid() || input.value !== previous) return null;
      const next = mode === "append" && previous ? `${previous}\n\n${text}` : text;
      try { write(next); } catch { return null; }
      let undone = false;
      return { undo() {
        // Never replace a newer user edit, a sent draft, or another agent's input.
        if (undone || !valid() || input.value !== next) return false;
        try { write(previous); undone = true; return true; } catch { return false; }
      } };
    },
  };
}

const taskDragType = `application/x-${PLUGIN_ID}-task`;
const taskRowAttribute = `data-${PLUGIN_ID}-task`;
export type TaskDropTarget = { key: string; edge: "before" | "after" };
let activeTaskDrag: { scope: string; key: string } | null = null;
type TaskDragEvent = {
  preventDefault(): void;
  clientY: number;
  target: { closest?(selector: string): DragElement | null } | null;
  relatedTarget: unknown;
  dataTransfer: {
    effectAllowed: string;
    dropEffect: string;
    setData(type: string, value: string): void;
    getData(type: string): string;
  } | null;
};
type DragElement = {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  contains(target: unknown): boolean;
  getBoundingClientRect(): { top: number; height: number };
  addEventListener(name: string, listener: (event: TaskDragEvent) => void): void;
  removeEventListener(name: string, listener: (event: TaskDragEvent) => void): void;
};

export function enableTaskDrag(node: unknown, scope: string, key: string) {
  if (!node || Platform.OS !== "web") return;
  const element = node as DragElement;
  const start = ({ dataTransfer }: TaskDragEvent) => {
    if (!dataTransfer) return;
    activeTaskDrag = { scope, key };
    dataTransfer.effectAllowed = "move";
    dataTransfer.setData(taskDragType, key);
  };
  const end = () => { if (activeTaskDrag?.scope === scope && activeTaskDrag.key === key) activeTaskDrag = null; };
  element.setAttribute("draggable", "true");
  element.setAttribute(taskRowAttribute, key);
  element.addEventListener("dragstart", start);
  element.addEventListener("dragend", end);
  return () => {
    end();
    element.removeEventListener("dragstart", start);
    element.removeEventListener("dragend", end);
    element.removeAttribute(taskRowAttribute);
    element.removeAttribute("draggable");
  };
}

export function enableTaskDrop(node: unknown, options: {
  scope: string;
  accepts(key: string): boolean;
  onDrop(key: string, target: TaskDropTarget | null): void;
  onHover(hovered: boolean, target: TaskDropTarget | null): void;
}) {
  if (!node || Platform.OS !== "web") return;
  const element = node as DragElement;
  const targetAt = (event: TaskDragEvent): TaskDropTarget | null => {
    const row = event.target?.closest?.(`[${taskRowAttribute}]`);
    const key = row?.getAttribute(taskRowAttribute);
    if (!row || !key || !element.contains(row)) return null;
    const bounds = row.getBoundingClientRect();
    return { key, edge: event.clientY < bounds.top + bounds.height / 2 ? "before" : "after" };
  };
  const over = (event: TaskDragEvent) => {
    if (!event.dataTransfer || activeTaskDrag?.scope !== options.scope || !options.accepts(activeTaskDrag.key)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    options.onHover(true, targetAt(event));
  };
  const leave = (event: TaskDragEvent) => {
    if (!event.relatedTarget || !element.contains(event.relatedTarget)) options.onHover(false, null);
  };
  const drop = (event: TaskDragEvent) => {
    const key = event.dataTransfer?.getData(taskDragType);
    if (!key || activeTaskDrag?.scope !== options.scope || activeTaskDrag.key !== key || !options.accepts(key)) return;
    event.preventDefault();
    options.onHover(false, null);
    options.onDrop(key, targetAt(event));
  };
  element.addEventListener("dragover", over);
  element.addEventListener("dragleave", leave);
  element.addEventListener("drop", drop);
  return () => {
    element.removeEventListener("dragover", over);
    element.removeEventListener("dragleave", leave);
    element.removeEventListener("drop", drop);
  };
}
