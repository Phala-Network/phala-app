import { cleanup, effect, signal, View } from "nsh";
import type { JSX } from "nsh";
import { api, appearance, backendConnected, capabilities, report, resettingSettings, saveAppearance, setPanel } from "../session";
import { placeHere } from "../settings-window";
import { agentsView } from "../pages/agents";
import type { Appearance, LaunchPreference, LaunchPreferences } from "../../shared/contracts";
import { icons, Segmented, Select, type IconSource } from "../ui";
import { confirm, Link, List, Notice, operation, Row, Toggle } from "./controls";
import { t } from "../i18n";
import { language, languageOptions } from "../language";

/** Language and appearance, then what starts with the system. */
export function General(props: { bare?: boolean }): JSX.Element {
  const place = placeHere();
  const preferences = signal<LaunchPreferences | undefined>(undefined);
  const saving = operation();
  effect(() => {
    if (!backendConnected()) {
      preferences.set(undefined);
      return;
    }
    let active = true;
    void api.getLaunchPreferences().then((next) => {
      if (active) preferences.update((current) => current ?? next);
    }, (error) => { if (active) report(error); });
    return () => { active = false; };
  });
  // The tray, the CLI and another window may change them too.
  cleanup(api.onLaunchPreferencesChange((next) => preferences.set(next)));

  const change = (name: LaunchPreference, enabled: boolean) => saving.run(async () => {
    preferences.set(await api.setLaunchPreference(name, enabled));
  });
  const toggleBackground = async () => {
    const enabled = !preferences()?.backgroundAtLogin;
    if (enabled || await confirm({
      title: t("general.offTitle"),
      message: t("general.offText"),
      confirmLabel: t("common.turnOff"),
      destructive: true,
    })) await change("backgroundAtLogin", enabled);
  };
  const unavailable = () => !preferences() || saving.busy() || resettingSettings();

  return <View>
    <List bare={props.bare}>
      <LanguageRow />
      <AppearanceRow />
      <If when={capabilities.launchAtLogin}>
        <Toggle title={t("general.open")} description={t("general.openAbout")} checked={preferences()?.openAtLogin} disabled={unavailable()} onToggle={() => void change("openAtLogin", !preferences()?.openAtLogin)} />
      </If>
      <If when={capabilities.backgroundAtLogin}>
        <Toggle title={t("general.background")} description={t("general.backgroundAbout")} checked={preferences()?.backgroundAtLogin} disabled={unavailable() || agentsView.changing()} onToggle={() => void toggleBackground()} />
      </If>
      <Toggle title={t("general.protect")} description={t("general.protectAbout")} checked={preferences()?.connectOnLaunch} disabled={unavailable()} onToggle={() => void change("connectOnLaunch", !preferences()?.connectOnLaunch)} />
      <If when={capabilities.notifications}>
        <Link title={t("common.notifications")} onPress={() => setPanel("notifications", place)} />
      </If>
    </List>
    <Notice text={saving.error() && t("general.failed", { error: saving.error() ?? "" })} />
  </View>;
}

/** The original's Monitor, Sun and Moon toggles. */
const appearances = (): ReadonlyArray<{ value: Appearance; label: string; icon: IconSource }> => [
  { value: "system", label: t("general.system"), icon: icons.monitor },
  { value: "light", label: t("common.light"), icon: icons.sun },
  { value: "dark", label: t("common.dark"), icon: icons.moon },
];

function LanguageRow(): JSX.Element {
  return <Row title={t("general.language")}>
    <View class="max-w-48 items-end">
      <Select compact label={t("general.language")} value={language.value()} options={languageOptions(t("general.system"))} onChange={language.set} />
    </View>
  </Row>;
}

/** The saved appearance as icon toggles; the shell applies it to the window natively. */
function AppearanceRow(): JSX.Element {
  const saving = operation();
  return <>
    <Row title={t("common.appearance")}>
      <Segmented iconOnly label={t("common.appearance")} value={appearance()} options={appearances()} disabled={!backendConnected() || resettingSettings() || saving.busy()}
        onChange={(next) => void saving.run(() => saveAppearance(next))} />
    </Row>
    <Notice text={saving.error() && t("general.appearanceFailed", { error: saving.error() ?? "" })} />
  </>;
}
