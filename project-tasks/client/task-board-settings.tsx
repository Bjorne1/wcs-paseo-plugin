import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { taskCreationSettings } from "../shared/task-settings";
import { t } from "../shared/text";
import { Banner, Segmented, Skeleton, space } from "./kit";
import { FieldLabel } from "./ui";

export function TaskBoardSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(taskCreationSettings);
  if (settings.status === "loading") return <Skeleton theme={theme} rows={2} />;
  if (settings.status !== "ready") return <Banner theme={theme} tone="danger" message={settings.error}
    action={{ label: t("launchUi.reload"), onPress: () => void settings.reload() }} />;
  const value = settings.values.placement ?? "top";
  const label = t("settings.newTaskPlacement");
  return <View style={{ gap: space.sm }}>
    <FieldLabel theme={theme}>{label}</FieldLabel>
    <Segmented theme={theme} accessibilityLabel={label} value={value}
      options={[{ value: "top", label: t("settings.taskAtTop") }, { value: "bottom", label: t("settings.taskAtBottom") }]}
      onChange={placement => {
        if (!settings.saving && placement !== value) void settings.save({ ...settings.values, placement }, settings.revision);
      }} />
    {settings.saveError ? <Banner theme={theme} tone="danger" message={settings.saveError} /> : null}
  </View>;
}
