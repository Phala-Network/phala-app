import { lifecycle, resource, signal, View } from "nsh";
import type { JSX } from "nsh";
import { api, capabilities, refresh, report } from "../session";
import { Button } from "../ui";
import { AuthoredError } from "../../shared/lib/error-message";
import type { AgentAccessStatus, NotificationConfiguration, NotificationPreferences } from "../../shared/contracts";
import { failure, Notice, operation, Row, Toggle } from "./controls";
import { t } from "../i18n";

const NOTIFICATION_KINDS = ["gateway", "localApi", "verification"] as const satisfies ReadonlyArray<keyof NotificationPreferences>;

function permissionNotice(config: NotificationConfiguration | undefined): string | undefined {
  if (!config?.preferences.enabled || (config.permission === "granted" && config.alertsEnabled !== false)) return undefined;
  switch (config.permission) {
    case "granted": return t("notifications.noBanners");
    case "denied": return t("notifications.denied");
    case "notDetermined": return t("notifications.undetermined");
    default: return t("notifications.unknown");
  }
}

/**
 * Notification preferences with the system permission they need, and on the
 * sandboxed build, access to Home for agent configurations.
 */
export function Permissions(): JSX.Element {
  return <View>
    <If when={capabilities.notifications}><Notifications /></If>
    <If when={capabilities.sandboxHomeAccess}><HomeAccess /></If>
    <If when={!capabilities.notifications && !capabilities.sandboxHomeAccess}>
      <Notice tone="neutral" text={t("notifications.nothing")} />
    </If>
  </View>;
}

function Notifications(): JSX.Element {
  // The user can change permission in system settings while this sheet stays open.
  const config = resource(() => lifecycle() === "active", () => api.getNotificationSettings());
  const saving = operation();
  const busy = () => saving.busy() || config.loading();
  // The shell asks for the system permission when notifications are turned on.
  const change = (key: keyof NotificationPreferences, enabled: boolean) => saving.run(async () => {
    const current = config();
    if (!current) return;
    try {
      await api.saveNotificationSettings({ ...current.preferences, [key]: enabled });
      if (key === "enabled" && enabled && current.permission === "notDetermined") {
        await api.requestNotificationPermission().catch(() => {
          throw new AuthoredError(t("notifications.requestFailed"));
        });
      }
    } finally {
      config.refetch();
    }
  });
  const permissionAction = () => saving.run(async () => {
    try {
      if (config()?.permission === "notDetermined") await api.requestNotificationPermission();
      else await api.openNotificationSettings();
    } finally {
      config.refetch();
    }
  });
  return <View>
    <Notice tone="warning" text={permissionNotice(config())} />
    <If when={Boolean(permissionNotice(config())) && config()?.permission !== "unsupported"}>
      <View class="mb-2 flex-row justify-end">
        <Button label={config()?.permission === "notDetermined" ? t("notifications.allowButton") : t("notifications.openSystem")} disabled={busy()} onPress={() => void permissionAction()} />
      </View>
    </If>
    <View>
      <Toggle title={t("notifications.allow")} checked={config()?.preferences.enabled} disabled={!config() || busy()} onToggle={() => void change("enabled", !config()?.preferences.enabled)} />
      <Each of={NOTIFICATION_KINDS} key={(kind) => kind}>
        {(kind) => <Toggle title={t(`notifications.${kind()}`)} description={t(`notifications.${kind()}About`)} checked={config()?.preferences[kind()]} disabled={!config()?.preferences.enabled || busy()} onToggle={() => void change(kind(), !config()?.preferences[kind()])} />}
      </Each>
    </View>
    <Notice text={saving.error()} />
    <If when={config.error()}>
      {(error) => <View class="items-start">
        <Notice text={failure(t("notifications.readFailed"), error())} />
        <Button label={t("common.retry")} disabled={busy()} onPress={config.refetch} />
      </View>}
    </If>
  </View>;
}

/** The App Store build reads agent configurations in Home only once the user grants access. */
function HomeAccess(): JSX.Element {
  const status = signal<AgentAccessStatus | undefined>(undefined);
  const requesting = operation();
  void api.getAgentAccess().then((next) => status.set(next), report);
  const describe = (value: AgentAccessStatus | undefined) => value === "authorized" ? t("access.granted")
    : value === "reauthorizationRequired" ? t("access.lost")
    : t("agentRow.accessText");
  return <View>
    <Row title={t("access.title")} description={describe(status())}>
      <If when={status() !== undefined && status() !== "authorized"}>
        <Button label={requesting.busy() ? t("common.waiting") : status() === "reauthorizationRequired" ? t("common.reenable") : t("common.enable")} variant="primary" loading={requesting.busy()} disabled={requesting.busy()} onPress={() => void requesting.run(async () => {
          status.set(await api.requestAgentAccess());
          await refresh();
        })} />
      </If>
    </Row>
    <Notice text={requesting.error() && t("access.requestFailed", { error: requesting.error() ?? "" })} />
  </View>;
}
