import { t } from "../shared/text";
import { PLUGIN_ID } from "../shared/plugin-id";
import { currentLanguage, joinList } from "../shared/i18n";
import { useRpc, useSettings, useWorkspace, type PluginScreenProps, type PluginSurfaceProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { replaceEqualDeep, useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { BOARD_FILE_LIMIT_BYTES, INBOX_PROJECT_ID, OVERVIEW_LIMIT_BYTES, noteContentError, noteDisplayTitle, projectsRpc, readDashboardRpc, writeBoardChangeRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteKind, type TaskOrder, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { NoteDetail, type QuickToggle } from "./detail";
import { EditorForm, editorFor, newFields, type Editor } from "./editor";
import { ActionMenu, Banner, Button, EmptyState, IconButton, SearchField, Segmented, Skeleton, Spacer, SplitView, SyncStatus, Toolbar, fontSize, hairline, radius, relativeTime, space, toneColor, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { ProjectList } from "./projects";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";
import { ALL_PROJECT_ID, GroupHeader, KINDS, KIND_ICONS, KIND_LABELS, KIND_TONES, NoteCard, NoteRow, PickerButton, PrimaryIconButton, STATUSES, STATUS_LABELS, STATUS_TONES, ScopeMark, StatusGlyph, itemKey, statusColor, statusText, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { searchText } from "./search";
import type { AgentDirectory } from "./agent-directory";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks } from "./launch-ui";
import { QuickManager, QuickStrip, isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef, type QuickEntry } from "../shared/quick";
import { taskCreationSettings } from "../shared/task-settings";
import { enableTaskDrop, type TaskDropTarget } from "./web";
import { compareTasks, taskOrderBetween } from "../shared/task-order";
import { TASK_UNDO_MS, boardRequestId, completionUndo, type TaskUndo, type TaskUpdates } from "./task-updates";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices { directory: AgentDirectory; quick: QuickStore; tasks?: TaskUpdates }

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null; awaitingProject?: boolean };
type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
const ALL_PROJECTS: BoardProject = { id: ALL_PROJECT_ID, get name() { return t("board.allProjects"); }, path: "" };
/** Below this width (or when the host says so) one pane at a time: lists with collapsible sections, sheets for detail. */
const COMPACT_BELOW = 760;
/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };
const RECENT_COMPLETED = 5;
function errorText(error: unknown) { return error instanceof Error ? error.message : t("board.operationFailed"); }
function compareItems(a: BoardItem, b: BoardItem) { return Number(b.pinned) - Number(a.pinned) || Number(b.priority === "high") - Number(a.priority === "high") || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id); }
function byDeletion(a: BoardItem, b: BoardItem) { return (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "") || compareItems(a, b); }
const megabytes = (bytes: number) => t("board.megabytes", { count: Math.round(bytes / (1024 * 1024)) });
/** Why boards were left out of the overview (they exceed the size limits); the other projects still show. */
function unavailableReason(boards: readonly UnavailableBoard[]) {
  if (boards.every(board => board.reason === "file")) return t("board.fileTooLarge", { size: megabytes(BOARD_FILE_LIMIT_BYTES) });
  if (boards.every(board => board.reason === "total")) return t("board.totalTooLarge", { size: megabytes(OVERVIEW_LIMIT_BYTES) });
  return t("board.dataTooLarge");
}
function unavailableText(boards: readonly UnavailableBoard[], projectName: (projectId: string) => string) {
  const named = boards.flatMap(board => board.projectId ? [t("board.quotedProject", { name: projectName(board.projectId) })] : []), unnamed = boards.length - named.length;
  const names = joinList([...named.slice(0, 3), ...(unnamed ? [t("board.removedProjects", { count: unnamed })] : [])]);
  const who = named.length > 3 ? t("board.projectOverflow", { names, count: boards.length }) : names;
  return t("board.unavailableProjects", { projects: who, reason: unavailableReason(boards) });
}

function EditorDialog({ editor, onSave, onClose, onCopy, ...form }: Omit<ComponentProps<typeof EditorForm>, "onChange" | "onSave" | "onCopyDraft"> & {
  onSave: (draft: Editor) => void; onClose: () => void; onCopy: (text: string) => void;
}) {
  // Keystrokes only update the dialog. A new editor or an explicit reload of a conflicting revision remounts it.
  const [fields, setFields] = useState(editor.fields);
  return <Modal open title={t(editor.original ? "board.edit" : "board.create", { kind: kindNoun(fields.kind) })} onOpenChange={open => { if (!open) onClose(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <EditorForm {...form} editor={{ ...editor, fields }} onChange={patch => setFields(current => ({ ...current, ...patch }))}
        onSave={() => onSave({ ...editor, fields })} onCopyDraft={() => onCopy(`${fields.title}\n\n${fields.body}`.trim())} />
    </Modal.Content>
  </Modal>;
}

export function NotesSurface(props: PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] }) { return <NotesApp key={props.host.id} {...props} />; }

export function NotesWorkspacePanel(props: PluginWorkspacePanelProps & { services?: NotesServices }) {
  const workspace = useWorkspace(props.workspaceId, value => ({ projectId: value.projectId, name: value.projectDisplayName }));
  return <NotesApp key={props.host.id} {...props} defaultProjectId={workspace?.projectId} />;
}

function NotesApp(props: HostProps & { defaultProjectId?: string }) {
  const { theme, host, layout } = props;
  const loadDashboard = useRpc(readDashboardRpc);
  const queryClient = useQueryClient();
  const language = currentLanguage();
  const queryKey = useMemo(() => [PLUGIN_ID, "dashboard", host.id, language], [host.id, language]);
  const [width, setWidth] = useState(0);
  // A retained-but-inactive tab or collapsed sidebar lays this view out at zero size.
  const [collapsed, setCollapsed] = useState(false);
  const visible = useForeground() && !collapsed;
  const dashboard = useQuery({
    queryKey, retry: false, staleTime: 5_000, refetchOnWindowFocus: false, refetchIntervalInBackground: false, structuralSharing: false,
    queryFn: async (): Promise<DashboardData> => {
      // The query cache is shared by every open view of this host: its revision describes exactly what they show.
      const before = queryClient.getQueryData<DashboardData>(queryKey);
      const known = before?.revision;
      const refresh = before?.pendingProjectIds;
      const pending = new Set(refresh);
      const writtenBoards = pending.size && before ? before.boards.flatMap(({ projectId, token }) => token && pending.has(projectId) ? [{ projectId, token }] : []) : [];
      const update = await loadDashboard({ ...(known ? { revision: known } : {}), ...(refresh?.length ? { refreshProjectIds: refresh } : {}), ...(writtenBoards.length ? { writtenBoards } : {}) });
      const current = queryClient.getQueryData<DashboardData>(queryKey);
      if (update.unchanged && !current) return mergeDashboard(undefined, await loadDashboard({}), Date.now());
      return replaceEqualDeep(current, mergeDashboard(current, update, Date.now(), before?.writeEpoch ?? 0));
    },
    refetchInterval: query => pollInterval(visible, query.state.data, Date.now()),
  });
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) void dashboard.refetch({ cancelRefetch: false });
    wasVisible.current = visible;
  }, [visible, dashboard.refetch]);
  const patchBoard = useCallback((snapshot: BoardSnapshot) => {
    queryClient.setQueryData<DashboardData>(queryKey, current => {
      const next = patchDashboard(current, snapshot, Date.now());
      // A task patch already shares unchanged items by identity. A deep comparison by index would copy every shifted row.
      return snapshot.token ? next : replaceEqualDeep(current, next);
    });
  }, [queryClient, queryKey]);
  useEffect(() => props.services?.tasks?.subscribe(patchBoard), [props.services?.tasks, patchBoard]);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width: next, height } = event.nativeEvent.layout;
    setCollapsed(next <= 0 || height <= 0);
    if (next > 0) setWidth(next);
  }, []);
  const compact = layout.compact || (width > 0 && width < COMPACT_BELOW);
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
    <Board {...props} dashboard={dashboard} queryKey={queryKey} patchBoard={patchBoard} compact={compact} width={width} visible={visible} />
  </View>;
}

function Board({ theme, host, layout, navigation, dashboard: board, queryKey, patchBoard, compact, width, defaultProjectId, services, params, visible }: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>; queryKey: readonly unknown[]; patchBoard: (board: BoardSnapshot) => void; compact: boolean; width: number; defaultProjectId?: string; visible: boolean;
}) {
  const { colors } = theme;
  const write = useRpc(writeBoardChangeRpc);
  const loadProjects = useRpc(projectsRpc);
  const taskCreation = useSettings(taskCreationSettings);
  const toast = useToast();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const lastRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const [scopeId, setScopeId] = useState(ALL_PROJECT_ID);
  const [kind, setKind] = useState<NoteKind>(params?.view === "quick" ? "prompt" : "task");
  const [search, setSearch] = useState("");
  const [trash, setTrash] = useState(false);
  const [groupByProject, setGroupByProject] = useState(false);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuHint, setMenuHint] = useState("");
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [erase, setErase] = useState<{ item: BoardItem } | { boards: BoardSnapshot[]; count: number } | null>(null);
  const [erasing, setErasing] = useState(false);
  const [launchItem, setLaunchItem] = useState<BoardItem | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [completion, setCompletion] = useState<{ undo: TaskUndo; title: string } | null>(null);
  const [expandedDoneScope, setExpandedDoneScope] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ status: TaskStatus; target: TaskDropTarget | null } | null>(null);
  const columns = useRef<Partial<Record<TaskStatus, View | null>>>({});
  // Only an explicit refresh shows 同步中; background polls must not re-render the board.
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({ mutationFn: async (input: WriteBoardInput) => {
    const base = queryClient.getQueryData<DashboardData>(queryKey)?.boards.find(board => board.projectId === input.projectId);
    const op = input.operation;
    const task = op.type === "create" ? op.fields.kind === "task"
      : op.type === "update" && (op.fields.kind ?? base?.items.find(item => item.id === op.id)?.kind) === "task";
    const baseToken = task ? (base ? base.token : null) : undefined;
    const result = await write(baseToken === undefined ? input : { ...input, baseToken });
    if ("board" in result) return result;
    // The server verified the exact base captured before the RPC, including external edits with the same revision.
    const previous = base?.items ?? [];
    const items = op.type === "create" ? [result.item, ...previous] : previous.map(item => item.id === result.itemId ? result.item : item);
    return { board: { projectId: input.projectId, revision: result.revision, token: result.token, items }, itemId: result.itemId, replayed: result.replayed };
  }, onSuccess: result => {
    if (services?.tasks) services.tasks.publish(result.board);
    else patchBoard(result.board);
  } });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!completion) return;
    const timer = setTimeout(() => setCompletion(null), TASK_UNDO_MS);
    return () => clearTimeout(timer);
  }, [completion]);
  // What the agents each note started are doing (cards, detail): the shared directory plus the plugin's launch records.
  const openAgent = useMemo(() => navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id }) : undefined, [navigation, host.id]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId: host.id, enabled: visible, open: openAgent });
  // 一键发送: the list the pills show, its manager, and keeping it in line with the notes.
  const quickList = useQuickList(services?.quick), saveQuick = useQuickSave(services?.quick);
  const quickRefs = useMemo(() => new Set(quickList.map(quickRef)), [quickList]);
  const [quickOpen, setQuickOpen] = useState(params?.view === "quick");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  useEffect(() => { if (params?.view === "quick") { setKind("prompt"); setTrash(false); setQuickOpen(true); } }, [params?.view]);

  const perform = async (projectId: string, operation: WriteBoardInput["operation"], key: string | null = null) => {
    if (inFlight.current) return null;
    inFlight.current = true;
    setOperationError(null); setPendingKey(key);
    const fingerprint = JSON.stringify({ projectId, operation });
    if (lastRequest.current?.fingerprint !== fingerprint) lastRequest.current = { fingerprint, id: boardRequestId() };
    try {
      const result = await mutation.mutateAsync({ projectId, requestId: lastRequest.current.id, operation });
      lastRequest.current = null;
      return result;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return null;
    } finally { inFlight.current = false; if (mounted.current) setPendingKey(null); }
  };
  const showCompletion = (before: BoardItem, result: BoardSnapshot) => {
    const undo = completionUndo(before, result);
    if (undo && mounted.current) setCompletion({ undo, title: noteDisplayTitle(before) });
  };
  const undoCompletion = async (undo: TaskUndo) => {
    const result = await perform(undo.projectId, { type: "update", id: undo.id, expectedRevision: undo.revision, fields: { status: undo.status } }, `${undo.projectId}:${undo.id}`);
    if (result && mounted.current) setCompletion(current => current?.undo === undo ? null : current);
  };
  const eraseConfirmed = async () => {
    if (!erase || erasing || inFlight.current) return;
    setErasing(true);
    try {
      if ("item" in erase) {
        const item = erase.item;
        if (!await perform(item.projectId, { type: "purge", id: item.id, expectedRevision: item.revision }, itemKey(item))) return;
        setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
        dropQuick([itemKey(item)]);
      } else {
        // The id is an argument, not the loop's `snapshot`: the app's Hermes gives a loop variable one slot for every
        // iteration, and React may run this update after the next iteration has started.
        const erased = (projectId: string) => setErase(current => current && "boards" in current ? { ...current, boards: current.boards.filter(board => board.projectId !== projectId) } : current);
        for (const snapshot of erase.boards) {
          if (!await perform(snapshot.projectId, { type: "emptyTrash", expectedRevision: snapshot.revision })) return;
          // Completed projects leave the confirmation, so retry after a later failure does not erase twice.
          erased(snapshot.projectId);
          dropQuick(snapshot.items.filter(item => item.deletedAt !== null).map(itemKey));
        }
      }
      setErase(null); toast.show(t("board.deleted"), { variant: "success" });
    } finally { setErasing(false); }
  };
  const copy = async (value: string) => {
    try { await copyText(value); toast.show(t("board.copied"), { variant: "success" }); }
    catch (error) { setOperationError(t("board.copyFailed", { error: errorText(error) })); }
  };
  /** Saves a change to the quick prompt list; a failure shows in the manager when it is open, else above the board. */
  const changeQuick = async (change: (entries: QuickEntry[]) => QuickEntry[] | null, done?: string) => {
    if (quickBusy) return;
    setQuickBusy(true); setQuickError(null);
    try { if (await saveQuick(change) && done && mounted.current) toast.show(done, { variant: "success" }); }
    catch (error) { if (mounted.current) (quickOpen ? setQuickError : setOperationError)(errorText(error)); }
    finally { if (mounted.current) setQuickBusy(false); }
  };
  /** Notes deleted for good leave the list (in the background: the deletion itself already succeeded). */
  const dropQuick = (refs: readonly string[]) => { if (refs.some(ref => quickRefs.has(ref))) void saveQuick(quickChanges.remove(refs)).catch(() => undefined); };
  const quickFor = (item: BoardItem): QuickToggle | undefined => {
    if (!services || item.kind !== "prompt" || item.deletedAt !== null) return undefined;
    const on = quickRefs.has(itemKey(item)), template = isTemplate(item);
    return { on, template, toggle: () => void changeQuick(quickChanges.toggle(item, on), on ? t("board.quickRemoved") : template ? t("board.quickAddedTemplate") : t("board.quickAdded")) };
  };
  const restoreVersion = (item: BoardItem, revision: number) => void perform(item.projectId, { type: "restoreVersion", id: item.id, expectedRevision: item.revision, revision }, itemKey(item)).then(result => {
    if (result && mounted.current) toast.show(t("board.restoredRevision", { revision }), { variant: "success" });
  });
  const repairHistory = async (item: BoardItem, expectedRevision: number) => {
    const result = await perform(item.projectId, { type: "repairHistory", id: item.id, expectedRevision }, itemKey(item));
    if (result && mounted.current) toast.show(t("board.discardedSnapshots"), { variant: "success" });
    return result !== null;
  };
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try { await board.refetch(); } finally { if (mounted.current) setRefreshing(false); }
  };

  const awaitingProject = sheet?.mode === "editor" && !!sheet.awaitingProject;
  const draftProjects = useQuery({
    queryKey: [PLUGIN_ID, "projects", host.id, currentLanguage()], queryFn: () => loadProjects({}),
    enabled: awaitingProject && !board.data?.projects.length, retry: false, refetchOnWindowFocus: false,
  });
  const projects = board.data?.projects.length ? board.data.projects : draftProjects.data?.projects ?? NO_PROJECTS;
  const boards = board.data?.boards ?? NO_BOARDS;
  // Quick prompt titles, {{variables}} and trash follow the notes; each entry only from a copy of its note newer than it.
  const latestBoards = useRef(boards);
  latestBoards.current = boards;
  useEffect(() => {
    if (!services?.quick.ready() || !board.data || !quickCorrections(quickList, boards)) return;
    void saveQuick(entries => quickCorrections(entries, latestBoards.current)).catch(() => undefined);
  }, [quickList, boards, services, board.data, saveQuick]);
  const quickNote = (entry: QuickEntry): BoardItem | null | undefined => {
    const snapshot = boards.find(candidate => candidate.projectId === entry.projectId);
    return snapshot ? snapshot.items.find(item => item.id === entry.itemId) ?? null : undefined;
  };
  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  const unavailableIds = useMemo(() => new Set(unavailable.flatMap(entry => entry.projectId ? [entry.projectId] : [])), [unavailable]);
  // One stable object per project (memoized rows compare it by reference); boards without a listed project get a stand-in.
  const projectOf = useMemo(() => {
    const known = new Map(projects.map(project => [project.id, project])), standIns = new Map<string, BoardProject>();
    return (projectId: string): BoardProject => {
      const project = known.get(projectId) ?? standIns.get(projectId);
      if (project) return project;
      const standIn = { id: projectId, name: projectId === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject"), path: "" };
      standIns.set(projectId, standIn);
      return standIn;
    };
  }, [projects]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  const scopeOptions = useMemo(() => [ALL_PROJECTS, ...projects], [projects]);
  const scope = scopeOptions.find(project => project.id === scopeId) ?? ALL_PROJECTS;
  // A project that disappeared from the list (removed elsewhere) falls back to the overview.
  useEffect(() => { if (board.data && scopeId !== ALL_PROJECT_ID && !projects.some(project => project.id === scopeId)) setScopeId(ALL_PROJECT_ID); }, [board.data, projects, scopeId]);
  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
  const { activeItems, trashedItems, counts, perProject } = useMemo(() => {
    const active: BoardItem[] = [], trashed: BoardItem[] = [], tally: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 }, perProject = new Map<string, number>();
    let total = 0;
    for (const item of allItems) {
      if (item.deletedAt === null) { perProject.set(item.projectId, (perProject.get(item.projectId) ?? 0) + 1); total++; }
      if (scopeId !== ALL_PROJECT_ID && item.projectId !== scopeId) continue;
      if (item.deletedAt === null) { active.push(item); tally[item.kind]++; } else trashed.push(item);
    }
    perProject.set(ALL_PROJECT_ID, total);
    return { activeItems: active, trashedItems: trashed, counts: tally, perProject };
  }, [allItems, scopeId]);
  const [settledSearch, setSettledSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSettledSearch(search), 160); return () => clearTimeout(timer); }, [search]);
  const needle = settledSearch.trim().toLowerCase();
  const sorted = useMemo(() => (trash ? [...trashedItems] : activeItems.filter(item => item.kind === kind))
    .sort(trash ? byDeletion : kind === "task" ? (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || compareTasks(a, b) : compareItems), [activeItems, trashedItems, trash, kind]);
  const items = useMemo(() => needle ? sorted.filter(item => searchText(item).includes(needle)) : sorted, [sorted, needle]);
  const visibleByKey = useMemo(() => new Map(items.map(item => [itemKey(item), item])), [items]);
  const boardView = kind === "task" && !trash && !groupByProject && !compact;
  const split = !compact && !boardView;
  const showProject = scopeId === ALL_PROJECT_ID;
  const byStatus = useMemo(() => {
    const columns: Record<TaskStatus, BoardItem[]> = { todo: [], doing: [], done: [] };
    for (const item of items) columns[item.status].push(item);
    return columns;
  }, [items]);
  const sections = useMemo<Section[]>(() => {
    if (trash) return [{ key: "trash", title: "", items, collapsible: false }];
    if (groupByProject) {
      const groups = new Map<string, BoardItem[]>();
      for (const item of items) { const group = groups.get(item.projectId); if (group) group.push(item); else groups.set(item.projectId, [item]); }
      const order = new Map(projects.map((project, index) => [project.id, index]));
      return [...groups].sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || a.localeCompare(b)).map(([projectId, group]) => ({
        key: `project:${projectId}`, title: projectName(projectId), projectId, collapsible: true,
        items: group,
      }));
    }
    if (kind === "task") return COMPACT_ORDER.map(status => ({ key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true }));
    return [{ key: "all", title: "", items, collapsible: false }];
  }, [trash, groupByProject, kind, items, byStatus, projects, projectName]);
  const selectedItem = split ? items.find(item => itemKey(item) === selectedKey) ?? sections.find(section => section.items.length)?.items[0] ?? null : null;
  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const editor = sheet?.mode === "editor" ? sheet.editor : null;
  const latestEditorItem = editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null;
  const editorChangedElsewhere = Boolean(editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);
  const taskDefaultsReady = projects.length > 0 && taskCreation.status !== "loading" && !taskCreation.saving;
  const creatingDisabled = kind !== "task" && !board.data;
  const recent = taskCreation.status === "ready" ? taskCreation.values.projectId : null;
  const creationProject = useCallback((noteKind: NoteKind) =>
    [scopeId, defaultProjectId, noteKind === "task" ? recent : null].find(id => projects.some(project => project.id === id && !project.retired)) ?? INBOX_PROJECT_ID,
  [scopeId, defaultProjectId, recent, projects]);
  useEffect(() => {
    if (awaitingProject && taskDefaultsReady) setSheet(current => current?.mode === "editor" && current.awaitingProject
      ? { ...current, awaitingProject: false, editor: { ...current.editor, projectId: creationProject("task") } } : current);
  }, [awaitingProject, taskDefaultsReady, creationProject]);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo") => {
    if (creatingDisabled) return;
    setOperationError(null);
    setSheet({ mode: "editor", returnTo: null, awaitingProject: kind === "task" && !taskDefaultsReady,
      editor: { original: null, projectId: creationProject(kind), fields: newFields(kind, status) } });
  };
  const closeSheet = () => { if (sheet?.mode === "editor" && inFlight.current) return; setSheet(null); setOperationError(null); };
  const cancelEditor = () => { setSheet(current => current?.mode === "editor" && current.returnTo ? { mode: "detail", key: current.returnTo } : null); setOperationError(null); };
  const save = async (draft: Editor) => {
    if (sheet?.mode !== "editor" || sheet.awaitingProject) return;
    const { returnTo } = sheet;
    if (noteContentError(draft.fields)) return;
    if (!projects.some(project => project.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const fields = { ...draft.fields, title: draft.fields.title.trim() };
    const taskPlacement = fields.kind === "task" && taskCreation.status === "ready" && taskCreation.values.placement === "bottom" ? "bottom" : undefined;
    const result = await perform(draft.projectId, draft.original ? { type: "update", id: draft.original.id, expectedRevision: draft.original.revision, fields }
      : { type: "create", fields, ...(taskPlacement ? { taskPlacement } : {}) });
    if (!result) return;
    if (mounted.current) {
      if (scopeId !== ALL_PROJECT_ID && draft.projectId !== scopeId) setScopeId(ALL_PROJECT_ID);
      setKind(fields.kind); setTrash(false);
      if (fields.kind === "task") openSection(`status:${fields.status}`);
      if (!draft.original) { setSearch(""); setSelectedKey(`${draft.projectId}:${result.itemId}`); }
      setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
      if (draft.original?.kind === "task" && fields.kind === "task" && fields.status === "done") showCompletion(draft.original, result.board);
      toast.show(draft.original ? t("board.saved") : t("board.savedTo", { project: projectName(draft.projectId) }), { variant: "success" });
    }
    if (!draft.original && fields.kind === "task") {
      const remembered = taskCreation.status === "ready" && (taskCreation.values.projectId === draft.projectId
        || await taskCreation.save({ ...taskCreation.values, projectId: draft.projectId }, taskCreation.revision));
      if (!remembered && mounted.current) setOperationError(t("board.rememberProjectFailed"));
    }
  };
  const openMenu = () => {
    const syncedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt;
    setMenuHint(syncedAt ? t("board.storedAndSynced", { host: host.label, time: relativeTime(syncedAt) }) : t("board.storedAt", { host: host.label }));
    setMenuOpen(true);
  };

  const changeTask = async (item: BoardItem, next: TaskStatus, taskOrder?: TaskOrder) => {
    const result = await perform(item.projectId, {
      type: "update", id: item.id, expectedRevision: item.revision,
      fields: next === item.status ? {} : { status: next }, ...(taskOrder ? { taskOrder } : {}),
    }, itemKey(item));
    if (!result || !mounted.current) return;
    if (next === "done") showCompletion(item, result.board);
    else if (next !== item.status) {
      setCompletion(current => current?.undo.id === item.id && current.undo.projectId === item.projectId ? null : current);
      if (!boardView && sheet === null) toast.show(t("board.movedStatus", { status: STATUS_LABELS[next] }), { variant: "success" });
    }
  };

  // Stable row callbacks that always run the latest handlers, so memoized rows skip unrelated re-renders.
  const latest = useRef<NoteActions>(null as unknown as NoteActions);
  latest.current = {
    open: item => { setOperationError(null); if (split) setSelectedKey(itemKey(item)); else setSheet({ mode: "detail", key: itemKey(item) }); },
    start: item => { setSheet(null); setLaunchItem(item); setLaunchOpen(true); },
    edit: item => { setOperationError(null); setSheet({ mode: "editor", editor: editorFor(item), returnTo: sheet?.mode === "detail" ? itemKey(item) : null }); },
    copy: item => void copy(item.body || item.title),
    remove: item => void perform(item.projectId, { type: "delete", id: item.id, expectedRevision: item.revision }, itemKey(item)).then(result => {
      if (!result || !mounted.current) return;
      setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
      toast.show(t("board.trashed"), { variant: "success" });
    }),
    restore: item => void perform(item.projectId, { type: "restore", id: item.id, expectedRevision: item.revision }, itemKey(item)).then(result => {
      if (!result || !mounted.current) return;
      setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
      toast.show(t("board.restoredKind", { kind: KIND_LABELS[item.kind] }), { variant: "success" });
    }),
    status: (item, next) => void changeTask(item, next),
    update: (item, fields) => void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)),
  };
  const actions = useMemo<NoteActions>(() => ({
    open: item => latest.current.open(item), start: item => latest.current.start(item), edit: item => latest.current.edit(item), copy: item => latest.current.copy(item),
    remove: item => latest.current.remove(item), restore: item => latest.current.restore(item), status: (item, next) => latest.current.status(item, next), update: (item, fields) => latest.current.update(item, fields),
  }), []);
  const hasColumns = boardView && items.length > 0;
  const dragHandlers = useRef({
    accepts: (_key: string, _status: TaskStatus): boolean => false,
    drop: (_key: string, _status: TaskStatus, _target: TaskDropTarget | null) => {},
  });
  dragHandlers.current = {
    accepts(key, status) {
      const item = visibleByKey.get(key);
      if (!item || inFlight.current) return false;
      return status === "done" ? item.status === "doing" : item.status === status || (status === "doing" && item.status === "done");
    },
    drop(key, status, target) {
      const item = visibleByKey.get(key);
      if (!item || target?.key === key) return;
      if (status === "done") { void changeTask(item, status); return; }
      const ordered = allItems.filter(candidate => candidate.kind === "task" && candidate.deletedAt === null
        && candidate.status === status && candidate.pinned === item.pinned).sort(compareTasks);
      const previousIndex = ordered.indexOf(item);
      const remaining = ordered.filter(candidate => candidate !== item);
      const hit = target ? visibleByKey.get(target.key) : undefined;
      const visibleGroup = byStatus[status].filter(candidate => candidate !== item && candidate.pinned === item.pinned);
      const beforeGroup = hit?.pinned === true && !item.pinned;
      const anchor = hit?.pinned === item.pinned ? hit : beforeGroup ? visibleGroup[0] : visibleGroup.at(-1);
      const beforeAnchor = anchor === hit ? target?.edge === "before" : beforeGroup;
      const at = anchor ? remaining.indexOf(anchor) + Number(!beforeAnchor) : beforeGroup ? 0 : remaining.length;
      if (previousIndex === at) return;
      void changeTask(item, status, taskOrderBetween(item, remaining[at - 1], remaining[at]));
    },
  };
  useEffect(() => {
    if (!hasColumns) return;
    const removers = STATUSES.map(status => enableTaskDrop(columns.current[status], {
      scope: host.id,
      accepts: key => dragHandlers.current.accepts(key, status),
      onDrop: (key, target) => dragHandlers.current.drop(key, status, target),
      onHover: (hovered, target) => setDropHint(previous => {
        if (!hovered) return previous?.status === status ? null : previous;
        if (previous?.status === status && previous.target?.key === target?.key && previous.target?.edge === target?.edge) return previous;
        return { status, target };
      }),
    }));
    return () => { for (const remove of removers) remove?.(); };
  }, [hasColumns, host.id]);

  // ── Toolbar ────────────────────────────────────────────────────────────────────────────────────────────
  // Quiet unless something is happening: a spinner while refreshing on request, a dot while the last sync failed.
  const syncState = board.isError ? (board.data ? "stale" : "error") : refreshing ? "syncing" : null;
  const createLabel = t("board.create", { kind: kindNoun(kind) });
  const scopeButton = <PickerButton theme={theme} leading={<ScopeMark theme={theme} project={scope} />} label={scope.name} accessibilityLabel={t("board.filterProject", { project: scope.name })} onPress={() => setScopeOpen(true)} maxWidth={compact ? "45%" : 220} />;
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={trash ? t("board.searchTrash") : t("board.search", { kind: kindNoun(kind) })} />;
  // With icons the type switch measures ~221 px plus ~7 px per count digit. Beside it phones need ~127 px (新建, ···,
  // a sync dot, gaps) and desktops ~544 px (全部项目 untruncated, search at its basis, a sync dot, 新建, ···, gaps).
  // Narrower layouts drop the icons and keep the labels and colored counts.
  const kindIcons = width >= (compact ? 348 : 765) + 7 * KINDS.reduce((digits, value) => digits + String(counts[value]).length, 0);
  const kindTabs = <Segmented theme={theme} value={kind} size={compact ? "sm" : "md"} accessibilityLabel={t("board.type")} onChange={value => { setKind(value); setOperationError(null); }}
    options={KINDS.map(value => ({ value, label: KIND_LABELS[value], tone: KIND_TONES[value], ...(board.data ? { count: counts[value] } : {}), ...(kindIcons ? { icon: KIND_ICONS[value] } : {}) }))} />;
  const trashTitle = <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexShrink: 1, minWidth: 0 }}>
    <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={() => { setTrash(false); setSearch(""); }} />
    <Icon name="Trash2" size={14} color={toneColor(theme, "danger", "mark")} />
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{t("board.trash")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{trashedItems.length}</Text>
  </View>;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;
  const create = trash ? null : compact ? <PrimaryIconButton theme={theme} icon="Plus" label={createLabel} disabled={creatingDisabled} onPress={() => openCreate()} />
    : <Button theme={theme} label={createLabel} icon="Plus" variant="primary" disabled={creatingDisabled} onPress={() => openCreate()} />;
  const more = <IconButton theme={theme} icon="Ellipsis" label={t("board.more")} onPress={openMenu} />;
  const toolbar = compact ? <>
    <Toolbar theme={theme} border={false}>{trash ? trashTitle : kindTabs}<Spacer />{sync}{create}{more}</Toolbar>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>{scopeButton}{searchField}</View>
  </> : <Toolbar theme={theme}>
    {trash ? trashTitle : null}{scopeButton}{trash ? null : kindTabs}
    <Spacer />
    <View style={{ flexBasis: 200, flexShrink: 1, minWidth: 140 }}>{searchField}</View>
    {sync}{create}{more}
  </Toolbar>;
  const menuActions: MenuAction[] = trash ? [
    { key: "empty-trash", label: t("board.emptyTrash"), icon: "Trash2", tone: "danger", disabled: erasing || !trashedItems.length,
      hint: t("board.purgeCount", { count: trashedItems.length }), onPress: () => {
        setOperationError(null); setErase({ boards: boards.filter(board => (scopeId === ALL_PROJECT_ID || board.projectId === scopeId) && board.items.some(item => item.deletedAt !== null)), count: trashedItems.length });
      } },
    { key: "back", label: t("board.backToNotes"), icon: "ArrowLeft", onPress: () => { setTrash(false); setSearch(""); } },
    { key: "refresh", label: t("board.refresh"), icon: "RefreshCw", hint: menuHint, onPress: () => void refresh() },
  ] : [
    { key: "trash", label: t("board.trash"), icon: "Trash2", tone: "red", hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setTrash(true); setSearch(""); } },
    groupByProject ? { key: "group", label: kind === "task" ? t("board.byStatus") : t("board.ungroup"), icon: kind === "task" ? "Columns3" : "List", onPress: () => setGroupByProject(false) }
      : { key: "group", label: t("board.group"), icon: "Folders", onPress: () => setGroupByProject(true) },
    { key: "refresh", label: t("board.refresh"), icon: "RefreshCw", hint: menuHint, onPress: () => void refresh() },
  ];

  // ── Content ────────────────────────────────────────────────────────────────────────────────────────────
  const scopeUnavailable = unavailable.filter(entry => entry.projectId === scopeId);
  const empty = () => {
    // Notes that exist but are too large to show must not read as an empty project.
    if (scopeUnavailable.length) return <EmptyState theme={theme} icon="TriangleAlert" tone="warning" title={t("board.unavailableProject", { project: scope.name })} message={t("board.unavailableAdvice", { reason: unavailableReason(scopeUnavailable) })} />;
    if (needle) return <EmptyState theme={theme} icon="Search" tone={trash ? "neutral" : KIND_TONES[kind]} title={trash ? t("board.noMatchingNotes", { query: search.trim() }) : t("board.noMatchingKind", { query: search.trim(), kind: kindNoun(kind) })} action={{ label: t("board.clearSearch"), onPress: () => setSearch("") }} />;
    if (trash) return <EmptyState theme={theme} icon="Trash2" tone="neutral" title={t("board.trashEmpty")} />;
    return <EmptyState theme={theme} icon={KIND_ICONS[kind]} tone={KIND_TONES[kind]} title={scopeId === ALL_PROJECT_ID ? t("board.noKind", { kind: kindNoun(kind) }) : t("board.projectNoKind", { project: scope.name, kind: kindNoun(kind) })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate() }} />;
  };
  const row = (item: BoardItem) => <NoteRow key={itemKey(item)} theme={theme} item={item} project={showProject && !groupByProject ? projectOf(item.projectId) : null} selected={selectedItem !== null && itemKey(item) === itemKey(selectedItem)} busy={pendingKey === itemKey(item)} actions={actions} launches={launches} />;
  type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };
  const listEntries = useMemo<ListEntry[]>(() => boardView ? [] : sections.flatMap(section => {
    const open = !section.collapsible || Boolean(needle) || !closedSections.has(section.key);
    const entries: ListEntry[] = section.title ? [{ key: `head:${section.key}`, section, open }] : [];
    if (open) entries.push(...section.items.map(item => ({ key: itemKey(item), item })));
    if (open && section.collapsible && !section.items.length) entries.push({ key: `empty:${section.key}`, empty: true });
    return entries;
  }), [boardView, sections, needle, closedSections]);
  const list = <FlatList data={listEntries} keyExtractor={entry => entry.key} initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
    style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.xs, paddingBottom: space.xxl }}
    renderItem={({ item: entry }) => {
      if ("item" in entry) return row(entry.item);
      if ("empty" in entry) return <Text style={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>;
      const { section, open } = entry;
      return <GroupHeader theme={theme} title={section.title} count={section.items.length} open={open} onToggle={section.collapsible && !needle ? () => toggleSection(section.key) : undefined}
        leading={section.status ? <StatusGlyph theme={theme} status={section.status} size={14} /> : section.projectId ? <ScopeMark theme={theme} project={projectOf(section.projectId)} size={16} /> : undefined}
        color={section.status ? statusText(theme, section.status) : section.projectId ? colors.foreground : undefined} />;
    }} />;
  // Column heads carry the status color: glyph, name and count, over a rule in the same color.
  const canExpandDone = !needle && byStatus.done.length > RECENT_COMPLETED;
  const doneExpanded = expandedDoneScope === scopeId;
  const column = (status: TaskStatus) => <View key={status} ref={view => { columns.current[status] = view; }} testID={`task-column-${status}`} style={{
    flex: 1, minWidth: 0, minHeight: 0, borderRadius: radius.md,
    backgroundColor: dropHint?.status === status && (status === "done" || !dropHint.target) ? toneColor(theme, STATUS_TONES[status], "soft") : "transparent",
  }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40, paddingLeft: space.xs }}>
      <StatusGlyph theme={theme} status={status} size={14} />
      <Text style={{ color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
      <Text style={{ color: status === "todo" ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
      <Spacer />
      {status === "done" && canExpandDone ? <Button theme={theme} variant="ghost" size="sm" label={t(doneExpanded ? "board.collapseCompleted" : "board.viewCompleted")}
        onPress={() => setExpandedDoneScope(doneExpanded ? null : scopeId)} /> : null}
      <IconButton theme={theme} icon="Plus" size="sm" label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} disabled={creatingDisabled} onPress={() => openCreate(status)} />
    </View>
    <View style={{ height: 2, marginBottom: space.sm, borderRadius: 1, backgroundColor: status === "todo" ? colors.border : statusColor(theme, status) }} />
    <FlatList data={status === "done" && canExpandDone && !doneExpanded ? byStatus.done.slice(0, RECENT_COMPLETED) : byStatus[status]} keyExtractor={itemKey} initialNumToRender={10} maxToRenderPerBatch={10} windowSize={5}
      style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xl }} ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
      renderItem={({ item }) => <NoteCard theme={theme} item={item} project={showProject ? projectOf(item.projectId) : null} busy={pendingKey === itemKey(item)}
        actions={actions} launches={launches} dragScope={host.id} dropEdge={status !== "done" && dropHint?.target?.key === itemKey(item) ? dropHint.target.edge : undefined} />}
      ListEmptyComponent={<View style={{ minHeight: 64, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
      </View>} />
  </View>;
  let content: ReactNode;
  if (board.isPending) content = boardView ? <View style={{ flex: 1, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: 50 }}>{STATUSES.map(status => <View key={status} style={{ flex: 1 }}><Skeleton theme={theme} rows={3} /></View>)}</View> : <Skeleton theme={theme} rows={6} />;
  else if (!board.data) content = <EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("board.readFailed")} message={errorText(board.error)} action={{ label: t("board.retry"), icon: "RefreshCw", onPress: () => void refresh() }} />;
  else if (!items.length) content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  else if (boardView) content = <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md }}>{STATUSES.map(column)}</View>;
  else if (split) content = <SplitView theme={theme} compact={false} showDetail listWidth={Math.round(Math.min(420, Math.max(320, width * 0.36)))} list={list}
    detail={selectedItem ? <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.xl, maxWidth: 760 }}>
      <NoteDetail key={itemKey(selectedItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: selectedItem }); }} item={selectedItem} project={projectOf(selectedItem.projectId)} actions={actions} busy={pendingKey === itemKey(selectedItem) || quickBusy} compact={false} onRestoreVersion={revision => restoreVersion(selectedItem, revision)} onRepairHistory={revision => repairHistory(selectedItem, revision)} quick={quickFor(selectedItem)} launches={launches} />
    </ScrollView> : null} />;
  else content = list;

  const completionBanner = completion ? <Banner theme={theme} tone="success" message={t("board.taskCompleted", { title: completion.title })}
    action={{ label: t("board.undoCompletion"), onPress: () => void undoCompletion(completion.undo) }} onDismiss={() => setCompletion(null)} /> : null;
  return <View style={{ flex: 1, minHeight: 0 }}>
    {toolbar}
    {completionBanner && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>{completionBanner}</View> : null}
    {operationError && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
    {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
    {unavailable.length > 0 && scopeUnavailable.length === 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}
    {services && kind === "prompt" && !trash ? <QuickStrip theme={theme} entries={quickList} compact={compact} onManage={() => { setQuickError(null); setQuickOpen(true); }} /> : null}
    <View style={{ flex: 1, minHeight: 0 }}>{content}</View>

    {sheetItem ? <Modal title={t(sheetItem.deletedAt ? "board.trashDetail" : "board.detail", { kind: KIND_LABELS[sheetItem.kind] })} open onOpenChange={open => { if (!open) closeSheet(); }}>
      <Modal.Content scrollable contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        {completionBanner}
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
        <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: sheetItem }); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact={compact} onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} />
      </Modal.Content>
    </Modal> : null}
    {editor ? <EditorDialog key={editor.original ? `${itemKey(editor.original)}:${editor.original.revision}` : "create"}
      theme={theme} editor={editor} projects={awaitingProject ? NO_PROJECTS : projects} projectName={projectName} busy={mutation.isPending} compact={compact}
      error={operationError ?? (awaitingProject && draftProjects.isError ? errorText(draftProjects.error) : null)} changedElsewhere={editorChangedElsewhere}
      onProject={projectId => setSheet(current => current?.mode === "editor" && !current.editor.original ? { ...current, editor: { ...current.editor, projectId } } : current)}
      onCancel={cancelEditor} onClose={closeSheet} onSave={save} onCopy={copy}
      onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} /> : null}
    <Modal title={t("board.selectProject")} open={scopeOpen} onOpenChange={setScopeOpen}>
      <Modal.Content contentContainerStyle={{ paddingHorizontal: space.md, paddingVertical: space.md, gap: 0 }}>
        <ProjectList theme={theme} projects={scopeOptions} selectedId={scopeId} counts={perProject} unavailable={unavailableIds} loading={board.isPending} onSelect={project => { setScopeId(project.id); setScopeOpen(false); }} />
      </Modal.Content>
    </Modal>
    <Modal title={erase && "item" in erase ? t("board.purgeNote") : t("board.emptyTrash")} open={erase !== null} onOpenChange={open => { if (!open && !erasing) { setErase(null); setOperationError(null); } }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        <Banner theme={theme} tone="danger" message={erase && "item" in erase ? t("board.purgeWarning", { title: erase.item.title }) : t("board.emptyTrashWarning", { count: erase && "count" in erase ? erase.count : 0 })} />
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} /> : null}
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} disabled={erasing} grow onPress={() => { setErase(null); setOperationError(null); }} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" busy={erasing} grow onPress={() => void eraseConfirmed()} />
        </View>
      </Modal.Content>
    </Modal>
    <ActionMenu theme={theme} title={t("board.more")} open={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    {services ? <QuickManager theme={theme} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))} /> : null}
    {launchItem ? <LaunchDialog key={`${host.id}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={setLaunchOpen} /> : null}
  </View>;
}
