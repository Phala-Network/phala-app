import { signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Collapsible } from "nsh/base";
import { api, backendConnected, capabilities, isWeb, notify, protectionPending, report, resetSettings, resettingSettings, state } from "../session";
import { agentsView } from "../pages/agents";
import { Button, Icon, IconButton, icons, LIT_QUIET, Segmented, PressTarget, SECTION_TITLE } from "../ui";
import type { AboutLink, CliRegistration } from "../../shared/contracts";
import { parentDirectory } from "../../shared/lib/format";
import { formatList } from "../../shared/lib/intl";
import { afterReset, changeChannel, checkForUpdates, checks, ready, restartable, restartToUpdate, statusLabel, updates } from "./update-state";
import { Code, confirm, failure, Link, List, Notice, operation, Row, SectionTitle } from "./controls";
import { t } from "../i18n";

const PRODUCT_NAME = "Phala";
const confirmingRestart = signal(false);
/** The app restarts into a release it already downloaded; the web UI has the service install one. */
const updateLabel = () => isWeb ? t("updates.install") : t("menus.restart");

export function RestartButton(props: { sidebar?: boolean; compact?: boolean }): JSX.Element {
  async function restart() {
    const version = updates.info()?.version;
    if (confirmingRestart() || !restartable() || !version) return;
    confirmingRestart.set(true);
    try {
      if (await confirm({
        title: isWeb ? t("updates.installTitle") : t("updates.restartTitle"),
        message: t(isWeb ? "updates.installText" : "updates.restartText", { version }),
        confirmLabel: updateLabel(),
      })) await restartToUpdate(version);
    } finally {
      confirmingRestart.set(false);
    }
  }
  const onPress = () => void restart().catch(report);
  return <If when={restartable()}>
    <If when={props.compact} else={
      <Button label={updateLabel()} variant={props.sidebar ? "outline" : "primary"} icon={props.sidebar ? icons.rotateCw : undefined} disabled={confirmingRestart()} onPress={onPress} />
    }>
      <IconButton label={updateLabel()} icon={icons.rotateCw} disabled={confirmingRestart()} onPress={onPress} />
    </If>
  </If>;
}

/** About: the installed version with Check for Updates or the update button, and the project links. */
export function About(): JSX.Element {
  const ops = operation();
  const manual = () => {
    const info = updates.info();
    // The web UI keeps the command beside its button.
    return !updates.activity() && (isWeb || !ready()) && info?.version ? info : undefined;
  };
  const instructions = () => {
    const info = manual();
    if (!info || info.packageUrl) return undefined;
    return info.upgradeCommands.length ? info.upgradeCommands.join("\n") : info.downloadUrl ?? undefined;
  };
  const linkError = signal<string | undefined>(undefined);
  return <View>
    <SectionTitle title={t("updates.about")} />
    <List>
      <Row title={PRODUCT_NAME}>
        <Text class="text-sm font-medium tabular-nums text-card-foreground">{updates.installedVersion() ?? updates.info()?.currentVersion ? `v${updates.installedVersion() ?? updates.info()?.currentVersion}` : t("updates.noVersion")}</Text>
        <If when={isWeb || !restartable() || Boolean(updates.activity())}>
          <Text class="max-w-full select-text text-sm text-muted-foreground" role="status">{statusLabel()}</Text>
        </If>
        <RestartButton />
        <If when={!ready() && checks()}>
          <Button label={t("updates.check")} disabled={Boolean(updates.activity())} onPress={() => void checkForUpdates()} />
        </If>
      </Row>
      <If when={ready() ? updates.info()?.releaseUrl : undefined}>
        {(url) => <Row title={t("updates.whatsNew", { version: updates.info()?.version ?? "" })} description={url()} />}
      </If>
      <If when={manual()?.packageUrl}>
        {(url) => <Row title={t("updates.aur")} description={url()} />}
      </If>
      <If when={instructions()}>
        {(text) => <Row title={manual()?.upgradeCommands.length ? (isWeb ? t("updates.run") : t("updates.quitRun", { app: PRODUCT_NAME })) : t("updates.extract")}>
          <Code text={text()} />
          <Button label={t("common.copy")} onPress={() => void api.copyText(text()).then(() => notify(t("common.copied")), (error: unknown) => ops.error.set(failure(t("common.couldNotCopy"), error)))} />
        </Row>}
      </If>
      <Each of={ABOUT} key={(link) => link}>
        {(link) => <Link title={link() === "documentation" ? t("updates.documentation") : "GitHub"} external onPress={() => void api.openAboutLink(link()).catch((failed: unknown) => linkError.set(failure(t("updates.linkFailed"), failed)))} />}
      </Each>
    </List>
    <Notice text={ops.error()} />
    <Notice text={linkError()} />
  </View>;
}

/** The update channel, unless a package manager owns it. */
function ChannelRow(): JSX.Element {
  const ops = operation();
  const channelManaged = () => Boolean(updates.info()?.packageManagerChannel || updates.info()?.packageUrl);
  return <>
    <Row title={t("updates.channel")} description={channelManaged()
      ? updates.info()?.packageUrl ? t("updates.aurReleases") : t("updates.managed")
      : updates.info()?.channel === "beta" ? t("updates.betaReleases") : t("updates.stableReleases")}>
      <If when={!channelManaged()}>
        <Segmented label={t("updates.channel")} value={updates.info()?.channel} options={[{ value: "stable", label: t("updates.stable") }, { value: "beta", label: t("updates.beta") }]}
          disabled={!updates.info()?.channel || Boolean(updates.activity())}
          onChange={(next) => { void ops.run(() => changeChannel(next)); }} />
      </If>
    </Row>
    <Notice text={ops.error()} />
  </>;
}

const ABOUT: ReadonlyArray<AboutLink> = ["documentation", "github"];

/** The phala-ai command, the settings file, diagnostics and reset. `bare`: on a page of its own, where it does not fold. */
export function Advanced(props: { bare?: boolean }): JSX.Element {
  const ops = operation();
  const locked = () => !backendConnected() || protectionPending() || state().status === "verifying" || agentsView.changing();
  const confirmReset = async () => {
    const kept = [
      t("reset.profiles"), t("reset.token"), t("reset.usage"),
      ...capabilities.notifications ? [t("reset.notifications")] : [],
      ...capabilities.cliRegistration ? [t("reset.command")] : [],
    ];
    const confirmed = await confirm({
      title: t("reset.title"),
      message: t(capabilities.webUi ? "reset.textWebUi" : "reset.text", { kept: formatList(kept) }),
      confirmLabel: t("reset.confirm"),
      destructive: true,
    });
    if (confirmed && !locked()) await resetSettings(afterReset);
  };
  const open = signal(false);
  const list = () => <List bare={props.bare}>
    <If when={capabilities.nativeUpdates}><ChannelRow /></If>
    <If when={capabilities.cliRegistration}><CliCommand /></If>
    <If when={state().configFiles.configPath}>
      {(path) => <Row title={t("updates.file")} description={t("updates.fileAbout", { path: path() })}>
        <Button label={t("updates.copyPath")} onPress={() => void api.copyText(path()).then(() => notify(t("updates.pathCopied")), (error: unknown) => ops.error.set(failure(t("updates.pathFailed"), error)))} />
        <If when={!isWeb}>
          <Button label={t("updates.showFolder")} onPress={() => void api.revealSettingsFile().catch((error: unknown) => ops.error.set(failure(t("updates.showFailed"), error)))} />
        </If>
      </Row>}
    </If>
    <Row title={t("updates.export")}>
      <Button label={t("updates.exportButton")} accessibilityLabel={ops.busy() ? t("updates.exporting") : t("updates.export")} loading={ops.busy()} disabled={ops.busy() || resettingSettings()} onPress={() => void ops.run(() => api.saveDiagnosticsExport())} />
    </Row>
    <Row title={t("updates.reset")}>
      <Button label={t("updates.resetButton")} accessibilityLabel={resettingSettings() ? t("updates.resetting") : t("updates.reset")} loading={resettingSettings()} disabled={locked() || ops.busy()} onPress={() => void confirmReset()} />
    </Row>
  </List>;
  return <View classList={{ "mt-6": !props.bare }}>
    <If when={!props.bare} else={list()}>
      <Collapsible open={open()} content={list()}>
        <PressTarget expanded={open()} onPress={() => open.set(!open())}
          class={`-ml-3 mb-1 h-(--height-button) pointer-coarse:h-(--touch) flex-row items-center gap-1.5 self-start rounded-(--radius-update) px-3 ${LIT_QUIET}`}>
          <Text class={SECTION_TITLE}>{t("updates.advanced")}</Text>
          <View class={open() ? "rotate-90" : ""}><Icon source={icons.chevronRight} muted /></View>
        </PressTarget>
      </Collapsible>
    </If>
    <Notice text={ops.error()} />
  </View>;
}

function CliCommand(): JSX.Element {
  const registration = signal<CliRegistration | undefined>(undefined);
  const ops = operation();
  void api.getCliRegistration().then((next) => registration.set(next), report);
  const description = () => {
    const current = registration();
    if (!current) return t("command.unavailable");
    const directory = parentDirectory(current.commandPath);
    if (current.systemManaged) return t("command.managed", { directory });
    if (!current.installed) return t("command.default", { directory });
    return current.onPath ? t("command.onPath", { directory, command: current.command }) : t("command.notOnPath", { directory });
  };
  return <>
    <Row title={t("command.title", { command: registration()?.command ?? "phala-ai" })} description={description()}>
      <If when={registration() && !registration()?.systemManaged}>
        <Button label={ops.busy() ? t("command.working") : registration()?.installed ? t("command.remove") : t("command.install")} loading={ops.busy()} onPress={() => void ops.run(async () => {
          const current = registration();
          if (current) registration.set(await api.setCliRegistration(!current.installed));
        })} />
      </If>
    </Row>
    <If when={registration()?.startupError}>{(error) => <Notice tone="warning" text={error()} />}</If>
    <Notice text={ops.error()} />
  </>;
}
