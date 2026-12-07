import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { launchAgentOptionsRpc, type LaunchProvider } from "../shared/launch";
import { taskLaunchSettings, type AgentDefaults } from "../shared/task-settings";
import { t } from "../shared/text";
import { PLUGIN_ID } from "../shared/plugin-id";
import { currentLanguage } from "../shared/i18n";
import { Banner, Button, Skeleton, Spacer, fontSize, space } from "./kit";
import { AgentConfigFields, agentSelection, providerDefaults } from "./launch";
import { FieldLabel } from "./ui";

type Settings = SettingsState<typeof taskLaunchSettings.schema>;
type Theme = PluginSurfaceProps["theme"];

export function TaskLaunchSettings({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(taskLaunchSettings);
  const load = useRpc(launchAgentOptionsRpc);
  const catalog = useQuery({
    queryKey: [PLUGIN_ID, "launch-agent-options", host.id, currentLanguage()],
    queryFn: () => load({}), retry: false, refetchOnWindowFocus: false,
  });
  if (settings.status === "loading") return <Skeleton theme={theme} rows={3} />;
  if (settings.status !== "ready") return <Banner theme={theme} tone="danger" message={settings.error}
    action={{ label: t("launchUi.reload"), onPress: () => void settings.reload() }} />;
  return <View style={{ gap: space.lg }}>
    <TaskLaunchForm key={`${host.id}:${settings.revision}`} theme={theme} settings={settings} providers={catalog.data?.providers}
      catalogLoading={catalog.isPending} />
    {catalog.isError ? <Banner theme={theme} tone="danger" message={catalog.error.message}
      action={{ label: t("launchUi.reload"), onPress: () => void catalog.refetch() }} /> : null}
  </View>;
}

function TaskLaunchForm({ theme, settings, providers, catalogLoading }: {
  theme: Theme; settings: Extract<Settings, { status: "ready" }>; providers?: LaunchProvider[]; catalogLoading: boolean;
}) {
  const [includeTitle, setIncludeTitle] = useState(settings.values.includeTitle);
  const [agent, setAgent] = useState(settings.values.agent);
  const [saving, setSaving] = useState(false);
  const changedAgent = agent !== settings.values.agent;
  const validAgent = !agent || agentSelection(providers ?? [], agent).valid;
  const busy = settings.saving || saving;
  const canSave = !busy && (includeTitle !== settings.values.includeTitle || changedAgent) && (!changedAgent || validAgent);
  const setAgentFields = (patch: Partial<AgentDefaults>) => setAgent(current => ({ ...(current ?? providerDefaults(undefined)), ...patch }));
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try { await settings.save({ includeTitle, agent }, settings.revision); }
    finally { setSaving(false); }
  };
  const { colors } = theme;
  return <View style={{ gap: space.lg }}>
    <Pressable accessibilityRole="checkbox" accessibilityLabel={t("settings.sendTitle")} accessibilityState={{ checked: includeTitle, disabled: busy }}
      disabled={busy} onPress={() => setIncludeTitle(value => !value)}
      style={{ minHeight: 40, flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Icon name={includeTitle ? "SquareCheck" : "Square"} size={20} color={includeTitle ? colors.accent : colors.foregroundMuted} />
      <Text style={{ fontSize: fontSize.body, color: colors.foreground }}>{t("settings.sendTitle")}</Text>
    </Pressable>
    <View style={{ gap: space.md }}>
      <FieldLabel theme={theme}>{t("settings.defaultAgent")}</FieldLabel>
      {catalogLoading ? <Skeleton theme={theme} rows={2} /> : null}
      {providers ? <AgentConfigFields theme={theme} config={agent ?? providerDefaults(undefined)} providers={providers} onChange={setAgentFields} disabled={busy} /> : null}
      {agent && providers && !validAgent ? <Banner theme={theme} tone="warning" message={t("launchUi.agentUnavailable")} /> : null}
      {agent ? <Button theme={theme} label={t("settings.hostDefaults")} disabled={busy} onPress={() => setAgent(null)} /> : <Text style={{ color: colors.foregroundMuted }}>{t("settings.usingHostDefaults")}</Text>}
    </View>
    {settings.saveError ? <Banner theme={theme} tone="danger" message={settings.saveError} /> : null}
    <View style={{ flexDirection: "row", gap: space.sm }}>
      <Spacer />
      <Button theme={theme} label={t("editor.save")} variant="primary" disabled={!canSave} busy={busy} onPress={() => void save()} />
    </View>
  </View>;
}
