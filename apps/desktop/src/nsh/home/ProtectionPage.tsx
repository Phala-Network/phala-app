// The page of Protection: its state, account and switch, then the two it governs alike,
// the agents and the Local API. The models of its service are one press away.
import { View } from "nsh";
import { Agents } from "../Agents";
import { Models } from "../Models";
import { GettingStarted, LocalApiCard, StatusCard } from "../Overview";
import { PageContent, pageInset } from "../pages/PageContent";
import { backendUnavailable, navigate, page, state } from "../session";
import { Muted, Segmented } from "../ui";
import { t } from "../i18n";

/** What the state means for the agents and the Local API. */
function meaning(): string | undefined {
  const { phase, action } = state().protection;
  if (backendUnavailable()) return undefined;
  if (action.operation === "start") return t("home.off");
  return phase === "protected" ? t("home.on") : phase === "verificationFailed" ? t("home.refused") : undefined;
}

export function ProtectionPage(props: { sidebar: number }) {
  const inset = () => pageInset(props.sidebar);
  const shown = () => page() === "models" ? "models" : "agents";
  return (
    <View class="min-h-0 flex-1">
      <View class="pt-4" style={{ paddingLeft: inset(), paddingRight: inset() }}>
        <Segmented label={t("page.protection")} value={shown()} onChange={navigate}
          options={[{ value: "agents", label: t("page.protection") }, { value: "models", label: t("page.models") }] as const} />
      </View>
      <If when={shown() === "agents"}><PageContent status inset={inset()}><Protection /></PageContent></If>
      <If when={shown() === "models"}><PageContent inset={inset()}><Models /></PageContent></If>
    </View>
  );
}

function Protection() {
  return (
    <View class="@container/overview gap-4">
      <View class="grid grid-cols-2 gap-4 @max-[600px]/overview:grid-cols-1">
        <StatusCard />
        <If when={!state().profiles.length && !backendUnavailable()}><GettingStarted /></If>
        <LocalApiCard />
      </View>
      <If when={meaning()}>{(text) => <Muted text={text()} />}</If>
      <Agents />
    </View>
  );
}
