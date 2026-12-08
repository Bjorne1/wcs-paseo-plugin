import { t } from "../shared/text";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardEntry, BoardStore } from "./store";
import { boardProjects, type ProjectDirectory } from "./dashboard";
import { noteContext, templateVariables, type ComposerNote } from "../shared/composer";
import type { BoardItem } from "../shared/schema";

const LIMIT = 40;
type SearchEntry = { item: BoardItem; projectName: string; text?: string };
type BoardIndex = { name: string; notes: SearchEntry[] };
type RankedNotes = { notes: SearchEntry[]; texts: (string | undefined)[] };
type Ranking = { boards: BoardIndex[]; all?: RankedNotes; prompts?: RankedNotes };
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const newestFirst = (a: string, b: string) => a < b ? 1 : a > b ? -1 : 0;

/** Rank notes once per board change and normalize each body only when a search reaches it. */
export class ComposerLibrary {
  private indexes = new WeakMap<BoardEntry, BoardIndex>();
  private ranking?: Ranking;
  constructor(private readonly store: BoardStore, private readonly projects: ProjectDirectory) {}

  private rank(entries: readonly BoardEntry[], names: ReadonlyMap<string, string>, promptsOnly: boolean): RankedNotes {
    const boards = entries.map(entry => {
      const name = names.get(entry.snapshot.projectId) ?? t("serverComposer.historicalProject");
      const cached = this.indexes.get(entry);
      if (cached?.name === name) return cached;
      const notes = entry.snapshot.items.filter(item => !item.deletedAt).map(item => ({ item, projectName: name }));
      const index = { name, notes };
      this.indexes.set(entry, index);
      return index;
    });
    const previous = this.ranking;
    const ranking: Ranking = previous && previous.boards.length === boards.length && boards.every((board, index) => board === previous.boards[index])
      ? previous : (this.ranking = { boards });
    const key = promptsOnly ? "prompts" : "all";
    const cached = ranking[key];
    if (cached) return cached;
    const notes: SearchEntry[] = [];
    for (const board of boards) {
      for (const note of board.notes) if (!promptsOnly || note.item.kind === "prompt") notes.push(note);
    }
    // The store writes fixed-width ISO timestamps. Older documents may carry other strings.
    const compareDates = notes.every(({ item }) => utcTimestamp.test(item.updatedAt))
      ? newestFirst : (a: string, b: string) => b.localeCompare(a);
    notes.sort(({ item: a }, { item: b }) =>
      Number(b.pinned) - Number(a.pinned) || compareDates(a.updatedAt, b.updatedAt) || a.id.localeCompare(b.id));
    // Keep the text in rank order as well so a selective query can scan it without dereferencing each note.
    return ranking[key] = { notes, texts: new Array(notes.length) };
  }

  async search(paseo: PluginHandlerContext["paseo"], query: string, promptsOnly: boolean) {
    const [{ entries, unavailable }, projects] = await Promise.all([this.store.readEntries(), this.projects.list(paseo)]);
    const names = new Map(boardProjects(projects).map(project => [project.id, project.name]));
    const { notes, texts } = this.rank(entries, names, promptsOnly);
    const needle = query.trim().toLocaleLowerCase();
    const items: ComposerNote[] = [];
    for (let index = 0; index < notes.length; index++) {
      if (needle) {
        let text = texts[index];
        if (text === undefined) {
          const entry = notes[index]!;
          const { item, projectName } = entry;
          texts[index] = text = entry.text ??= `${item.title}\n${item.body}\n${projectName}`.toLocaleLowerCase();
        }
        if (!text.includes(needle)) continue;
      }
      if (items.length === LIMIT) return { items, truncated: true, unavailable: unavailable.length };
      const { item, projectName } = notes[index]!;
      items.push({ ...item, projectName });
    }
    return { items, truncated: false, unavailable: unavailable.length };
  }
  async attachments(paseo: PluginHandlerContext["paseo"], query: string) {
    const result = await this.search(paseo, query, false);
    return { items: result.items.map(item => ({
      id: `${item.projectId}:${item.id}`, identifier: t("serverComposer.identifier", { id: item.id.slice(0, 8) }), title: item.title,
      subtitle: t(templateVariables(item.body).length ? "serverComposer.subtitleTemplate" : "serverComposer.subtitle", { project: item.projectName, kind: { task: t("serverComposer.task"), prompt: t("serverComposer.prompt"), idea: t("serverComposer.idea") }[item.kind] }),
      url: `paseo-notes://note/${encodeURIComponent(item.projectId)}/${item.id}`,
      text: noteContext(item), resourceType: t("serverComposer.resourceType"),
    })) };
  }
}
