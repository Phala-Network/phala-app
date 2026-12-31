import { signal, Text, View, windowSize, type JSX } from "nsh";
import { AgentMark, Button, Icon, IconButton, icons, LeadText, LIT, Sheet, StateLabel, Switch, PressTarget } from "../ui";
import type { AgentStatus } from "../../shared/contracts";
import { agentsView, openWebsite, presence, requestAccess, setConnection } from "./agents";
import { serviceReason, t } from "../i18n";

function AgentAttention(props: { agent: AgentStatus; message: string; disabled: boolean }) {
  const open = signal(false);
  const close = () => open.set(false);
  const repair = () => props.disabled ? undefined : props.agent.repairAction;
  const label = () => {
    if (props.agent.authorized) return t("agentRow.checkModel");
    if (repair() === "reconnect") return t("agentRow.reconnect");
    if (repair() === "disconnect") return t("agentRow.finish");
    return t("agentRow.check");
  };
  const title = () => t("agentRow.title", { agent: props.agent.name, state: label() });
  return (
    <View class="max-w-full">
      <PressTarget accessibilityLabel={title()} class={`min-h-6 pointer-coarse:min-h-(--touch) max-w-full flex-row items-center gap-1.5 rounded-(--radius-tag) border border-border px-2 ${LIT}`} onPress={() => open.set(true)}>
        <View class="size-1.5 rounded-full bg-warning" />
        <Text class="shrink text-xs text-foreground">{label()}</Text>
      </PressTarget>
      <If when={open()}>
        <Sheet open title={title()} onClose={close} footer={
          <>
            <Button label={repair() ? t("common.cancel") : t("common.done")} onPress={close} />
            <If when={repair()}>
              {(action) => <Button variant="primary" label={t(action() === "reconnect" ? "agentRow.reconnectAgent" : "agentRow.disconnectAgent", { agent: props.agent.name })}
                onPress={() => {
                  const connect = action() === "reconnect";
                  close();
                  void setConnection(props.agent, connect);
                }} />}
            </If>
          </>
        }>
          <Text class="select-text text-sm text-muted-foreground">{props.message}</Text>
        </Sheet>
      </If>
    </View>
  );
}

/** What the user should know about the agent first. */
function agentNote(agent: AgentStatus): string | undefined {
  if (agent.attention) return serviceReason(agent.attention, agent.attentionCode);
  return agent.error ? serviceReason(agent.error, agent.errorCode) : undefined;
}

/**
 * One agent: its state and a switch that connects it, or a link to its
 * website while it is not installed. A row that needs attention offers the
 * repair the backend names.
 */
export function AgentRow(props: { agent: AgentStatus; disabled: boolean; detectionLabel?: string; compact?: boolean }): JSX.Element {
  const change = () => agentsView.pending()[props.agent.id];
  // Saved or asked for: the switch shows the connection it will have.
  const on = () => change() ?? props.agent.recorded;
  const actionable = () => on() || !props.agent.error;
  const note = () => change() === undefined && !props.detectionLabel ? agentNote(props.agent) : undefined;
  const state = () => presence(props.agent, props.detectionLabel);
  const locked = () => props.disabled || Boolean(props.detectionLabel) || !actionable() || change() !== undefined;
  // The name presses the switch, as a label does.
  const toggle = () => { if (!locked()) void setConnection(props.agent, !on()); };
  return (
    <View class="flex-row items-center gap-3" classList={{ "px-4 py-3": !props.compact, "grow min-h-9": !!props.compact }}>
      <AgentMark id={props.agent.id} name={props.agent.name} />
      <View class="min-h-(--height-button) pointer-coarse:min-h-(--touch) min-w-0 flex-1 justify-center" onPress={props.agent.installed ? toggle : undefined} focusable={false} accessible={props.agent.installed ? false : undefined}>
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1 @[304px]/agents:justify-between @max-[304px]/agents:flex-col @max-[304px]/agents:items-start">
          <Text class="max-w-full text-sm font-medium text-foreground">{props.agent.name}</Text>
          <If when={note()} else={
            <If when={props.agent.installed || props.detectionLabel}>
              <StateLabel tone={state().tone} text={state().label} />
            </If>
          }>
            {(message) => <AgentAttention agent={props.agent} message={message()} disabled={props.disabled} />}
          </If>
        </View>
      </View>
      <If when={props.agent.installed || props.detectionLabel} else={
        <If when={windowSize().width <= 440} else={
          <Button label={t("agentRow.website")} accessibilityLabel={t("agentRow.agentWebsite", { agent: props.agent.name })} trailingIcon={icons.externalLink} onPress={() => void openWebsite(props.agent)} />
        }>
          <IconButton label={t("agentRow.agentWebsite", { agent: props.agent.name })} icon={icons.externalLink} onPress={() => void openWebsite(props.agent)} />
        </If>
      }>
        <Switch
          label={t("agentRow.connection", { agent: props.agent.name })}
          checked={on()}
          disabled={locked()}
          busy={change() !== undefined}
          onToggle={toggle}
        />
      </If>
    </View>
  );
}

/** Explains Home access before the system asks for it. */
export function AccessNotice(): JSX.Element {
  const again = () => agentsView.access() === "reauthorizationRequired";
  return (
    <If when={agentsView.access() !== "authorized"}>
      <View role="status" class="flex-row flex-wrap items-center justify-between gap-3 rounded-(--radius-notice) border border-border bg-muted/35 px-3.5 py-2.5">
        <Icon source={icons.folderLock} muted />
        <LeadText class="text-xs" text={t("agentRow.access", { text: t("agentRow.accessText") })} />
        <Button
          loading={agentsView.authorizing()}
          label={agentsView.authorizing() ? t("common.waiting") : again() ? t("common.reenable") : t("common.enable")}
          disabled={!agentsView.access() || agentsView.authorizing()}
          onPress={() => void requestAccess()}
        />
      </View>
    </If>
  );
}
