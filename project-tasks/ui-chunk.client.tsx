import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { ChunkExtras } from "./client/lazy-chunk";
import { followText } from "./shared/i18n";
import { PLUGIN_ID } from "./shared/plugin-id";
import { NotesLanguageSettings } from "./client/settings";
import { TaskBoardSettings } from "./client/task-board-settings";
import { TaskLaunchSettings } from "./client/launch-settings";
import { NotesSurface, NotesWorkspacePanel } from "./client/board";
import { PromptScreen, PromptPopover } from "./client/composer";

// Paseo freezes exports before running the module body; keep the default hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(_client: PluginClientContext, extras?: ChunkExtras) {
  followText(extras?.text);
  return { notes: NotesSurface, prompts: PromptScreen, [PLUGIN_ID]: NotesWorkspacePanel, "prompt-popover": PromptPopover, language: NotesLanguageSettings,
    "task-launch-settings": TaskLaunchSettings, "task-board-settings": TaskBoardSettings };
}
