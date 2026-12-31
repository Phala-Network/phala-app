import { Text, View, type JSX } from "nsh";
import { Divider, Empty, Section } from "./ui";
import { backendUnavailable } from "./session";
import { agentsView } from "./pages/agents";
import { AccessNotice, AgentRow } from "./pages/agent-row";
import { t } from "./i18n";

const FRAME = "overflow-hidden rounded-(--radius-card) border border-card-border bg-card";

/** Every supported agent: the detected ones with their connection switch, the rest with their website. */
export function Agents(): JSX.Element {
  // Until access is granted and detection works, every agent is listed, locked.
  const label = () => agentsView.detectionLabel() ?? (agentsView.problem() ? t("agents.detectionUnavailable") : undefined);
  const installed = () => agentsView.agents().filter((agent) => agent.installed);
  const missing = () => agentsView.agents().filter((agent) => !agent.installed);
  // Before the first result nothing is known to be missing, so only the loading state shows.
  const listed = () => !label() && !agentsView.detecting();
  const connected = () => installed().filter((agent) => agent.connected).length;
  return (
    <View class="gap-5" classList={{ hidden: backendUnavailable() }}>
      <AccessNotice />
      <Section plain title={label() ? t("common.agents") : t("agents.detected")} detail={listed() ? t("agents.connectedCount", { count: connected() }) : undefined}>
        <View class={FRAME}>
          <If when={label()} else={
            <If when={installed().length > 0} else={<Empty text={agentsView.detecting() ? t("agents.detecting") : t("agents.none")} />}>
              <Each of={installed()} key={(agent) => agent.id}>
                {(agent, index) => (
                  <View>
                    <If when={index() > 0}><Divider /></If>
                    <AgentRow agent={agent()} disabled={agentsView.locked()} />
                  </View>
                )}
              </Each>
            </If>
          }>
            <Each of={agentsView.agents()} key={(agent) => agent.id}>
              {(agent, index) => (
                <View>
                  <If when={index() > 0}><Divider /></If>
                  <AgentRow agent={agent()} detectionLabel={label()} disabled />
                </View>
              )}
            </Each>
          </If>
        </View>
      </Section>
      <If when={listed() && missing().length > 0}>
        <Section plain title={t("agents.missing")}>
          <View class={FRAME}>
            <Each of={missing()} key={(agent) => agent.id}>
              {(agent, index) => (
                <View>
                  <If when={index() > 0}><Divider /></If>
                  <AgentRow agent={agent()} disabled={agentsView.locked()} />
                </View>
              )}
            </Each>
          </View>
        </Section>
      </If>
      <If when={listed()}>
        <Text class="text-xs leading-5 text-muted-foreground">{t("agents.about")}</Text>
      </If>
    </View>
  );
}
