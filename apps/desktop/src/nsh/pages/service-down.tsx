import { Text, View, type JSX } from "nsh";
import { api, report, startBackend, startingBackend, state } from "../session";
import { Button, icons, Muted } from "../ui";
import { serviceText, t } from "../i18n";
import { PreviousAppNotice, previousAppRunning, ReplacePreviousAppButton } from "../previous-app";

const appUpdated = () => state().appOutdated === true;

/** Why nothing goes on without the background service. The problem is the title above it, the way out follows. */
export function ServiceDownReason(): JSX.Element {
  return (
    <If when={appUpdated()} else={
      <If when={previousAppRunning()} else={
        <View class="gap-0.5">
          <If when={state().error}>
            {(error) => <Text class="select-text text-xs text-muted-foreground">{t("overview.details", { text: serviceText(error(), state().errorCode) })}</Text>}
          </If>
          <Muted text={t("overview.serviceStopped")} />
        </View>
      }>
        <PreviousAppNotice />
      </If>
    }>
      <View class="gap-0.5">
        <Text class="text-sm font-medium text-foreground">{t("overview.updated")}</Text>
        <Muted text={t("overview.updatedText")} />
      </View>
    </If>
  );
}

export function ServiceDownButton(): JSX.Element {
  const relaunch = () => void api.relaunch?.().catch(report);
  return (
    <If when={appUpdated() && api.relaunch} else={
      <If when={previousAppRunning()} else={
        <Button icon={icons.refreshCw} label={startingBackend() ? t("overview.starting") : t("overview.startService")} loading={startingBackend()} onPress={() => void startBackend()} />
      }>
        <ReplacePreviousAppButton />
      </If>
    }>
      <Button icon={icons.rotateCw} label={t("overview.restartApp")} onPress={relaunch} />
    </If>
  );
}
