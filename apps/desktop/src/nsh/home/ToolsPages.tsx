// The proxy's pages beside Chat. Nothing here knows where in the window it stands; Home.tsx decides that.
import { View } from "nsh";
import { Agents } from "../Agents";
import { Models } from "../Models";
import { PageContent, pageInset } from "../pages/PageContent";
import { navigate, page } from "../session";
import { Settings } from "../Settings";
import { Link, List, SectionTitle } from "../settings/controls";
import { Segmented } from "../ui";
import { Usage, type UsageCache, usageSelection } from "../Usage";
import { t } from "../i18n";

const TABS = ["agents", "usage", "models"] as const;
type Tab = typeof TABS[number];

/** Agents, Usage and Models, one press apart. */
export function ToolsPages(props: { sidebar: number; usageCache: UsageCache }) {
  const inset = () => pageInset(props.sidebar);
  const choose = (next: Tab) => navigate(next, next === "usage" ? usageSelection(props.usageCache)?.filters : undefined);
  const shown = () => TABS.find((tab) => tab === page()) ?? "agents";
  return (
    <View class="min-h-0 flex-1">
      <View class="pt-4" style={{ paddingLeft: inset(), paddingRight: inset() }}>
        <Segmented label={t("page.agents")} value={shown()} options={TABS.map((value) => ({ value, label: t(value === "agents" ? "common.agents" : `page.${value}`) }))} onChange={choose} />
      </View>
      <If when={shown() === "agents"}><PageContent inset={inset()}><Agents /></PageContent></If>
      <If when={shown() === "usage"}><PageContent inset={inset()}><Usage cache={props.usageCache} /></PageContent></If>
      <If when={shown() === "models"}><PageContent inset={inset()}><Models /></PageContent></If>
    </View>
  );
}

/** The app's settings, with the way to those of the chat. */
export function SettingsPage(props: { sidebar: number; onChatSettings?: () => void }) {
  return (
    <PageContent inset={pageInset(props.sidebar)}>
      <If when={props.onChatSettings}>
        {(open) => (
          <View>
            <SectionTitle title={t("page.chat")} />
            <List><Link title={t("home.chatSettings")} description={t("home.chatSettingsText")} onPress={() => open()()} /></List>
          </View>
        )}
      </If>
      <Settings />
    </PageContent>
  );
}
