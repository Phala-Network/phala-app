import { View } from "nsh";
import type { JSX } from "nsh";
import { capabilities, editorOf, isWeb, navigate, page, section, setPanel, settingsApart, signOut, state, status, type Destination, type Page } from "./session";
import { type Place, placeHere } from "./settings-window";
import { Button, providerMark, SheetContent, SheetFrame } from "./ui";
import { serviceHost } from "../shared/lib/format";
import { activeProfile, profileIsAvailable } from "../shared/lib/protection";
import { Link, List, Notice, Row, SectionTitle } from "./settings/controls";
import { General } from "./settings/General";
import { Profiles } from "./settings/Profiles";
import { LocalApi } from "./settings/LocalApi";
import { WebUi, webUiSummary } from "./settings/WebUi";
import { Privacy } from "./settings/Privacy";
import { Permissions } from "./settings/Permissions";
import { About, Advanced } from "./settings/Updates";
import { t } from "./i18n";

const SETTINGS_DIALOGS = [
  { id: "profiles", title: "common.profiles" },
  { id: "local-api", title: "settings.localApi" },
  { id: "web-ui", title: "settings.webUi" },
  { id: "notifications", title: "common.notifications" },
  { id: "privacy", title: "common.privacy" },
] as const;

function activeDialog(place: Place = "main") {
  const id = editorOf(section(place));
  if (id === "web-ui" && !capabilities.webUi) return;
  if (id === "notifications" && !capabilities.notifications) return;
  return SETTINGS_DIALOGS.find((entry) => entry.id === id);
}

/** Defer navigation until the editor closes. Both profile commands share one sheet. */
export function createMenuNavigation() {
  let pending: Destination | Page | undefined;
  let pageSheetOpen = false;
  function registerPageSheet() {
    const origin = page();
    pageSheetOpen = true;
    return () => {
      pageSheetOpen = false;
      if (status() === "ready" && page() === origin) resume();
      else pending = undefined;
    };
  }
  function request(target: Destination | Page) {
    // Nothing in this window is in the way of another.
    if (target === "settings" && settingsApart()) return navigate(target);
    const dialog = activeDialog();
    const profiles = target === "profiles" || target === "profile-setup";
    if (dialog || pageSheetOpen) pending = profiles && dialog?.id === "profiles" ? undefined : target;
    else if (profiles) setPanel(target);
    else navigate(target);
  }
  function resume() {
    if (activeDialog() || pageSheetOpen || !pending) return;
    const target = pending;
    pending = undefined;
    request(target);
  }
  return { request, resume, registerPageSheet };
}

function profileSummary(): string {
  const current = state();
  const profile = activeProfile(current);
  if (!profile) return t("settings.noProvider");
  const status = current.protection.phase === "protected" ? t("settings.protected") : profileIsAvailable(profile, current) ? t("settings.ready") : t("settings.needsCredential");
  return `${profile.name} · ${serviceHost(profile.remoteUrl)} · ${status}`;
}

/** What is wrong with the settings file. */
export function FileNotices(): JSX.Element {
  return <>
    <Notice text={state().configFiles.error && t("settings.fileError", { error: state().configFiles.error ?? "" })} />
    <Notice tone="warning" text={state().configFiles.warnings.length ? t("settings.fileWarnings", { warnings: state().configFiles.warnings.join("\n") }) : undefined} />
  </>;
}

export function Connections(props: { bare?: boolean }): JSX.Element {
  const place = placeHere();
  return <List bare={props.bare}>
    <Link title={t("common.profiles")} mark={providerMark(activeProfile(state())?.provider)} description={profileSummary()} disabled={state().protection.phase === "starting"} onPress={() => setPanel("profiles", place)} />
    <Link title={t("common.localApi")} description={t("settings.localApiAbout")} onPress={() => setPanel("local-api", place)} />
    <If when={capabilities.webUi}>
      <Link title={t("common.webUi")} description={webUiSummary(state().webUi)} onPress={() => setPanel("web-ui", place)} />
    </If>
    <If when={isWeb}>
      <Row title={t("settings.browser")} description={t("settings.browserAbout")}><Button label={t("settings.signOut")} onPress={signOut} /></Row>
    </If>
  </List>;
}

export function Settings(): JSX.Element {
  return <View>
    <FileNotices />

    <SectionTitle title={t("general.title")} />
    <General />

    <SectionTitle title={t("settings.connections")} />
    <Connections />

    <Advanced />

    <View class="mt-5"><About /></View>
  </View>;
}

export function WorkspaceDialog(): JSX.Element {
  const place = placeHere();
  const close = () => setPanel("", place);
  return <If when={activeDialog(place)}>
    {(dialog) => <If when={dialog().id === "profiles"} else={
      <SheetFrame open title={t(dialog().title)} onClose={close}>
        <If when={dialog().id === "local-api"}><LocalApi onClose={close} /></If>
        <If when={dialog().id === "web-ui"}><WebUi onClose={close} /></If>
        <If when={dialog().id === "notifications" || dialog().id === "privacy"}>
          <SheetContent footer={<Button label={t("common.done")} onPress={close} />}>
            <If when={dialog().id === "notifications"} else={<Privacy />}><Permissions /></If>
          </SheetContent>
        </If>
      </SheetFrame>
    }>
      <Profiles onClose={close} />
    </If>}
  </If>;
}
