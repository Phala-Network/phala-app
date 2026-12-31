// The page of Protection: its state, account and switch, and under them the two it governs
// alike, the agents and the Local API. The models of its service are one press away.
import { signal, Text, token, View, type JSX } from "nsh";
import { Models } from "../Models";
import { AccessNotice, AgentAttention } from "../pages/agent-row";
import { agentsView, openWebsite, setConnection } from "../pages/agents";
import { LocalApiExamples } from "../pages/local-api-examples";
import { PageContent, pageInset } from "../pages/PageContent";
import { SessionTime } from "../pages/protection";
import { useCopy } from "../pages/use-copy";
import { navigate, page, setPanel, state } from "../session";
import { AgentMark, Button, Icon, IconButton, icons, type IconSource, PressTarget, providerMark, Segmented, Switch, TONE_TEXT, toneColor } from "../ui";
import type { AgentStatus } from "../../shared/contracts";
import { serviceText, t } from "../i18n";
import { broken, localApi, profile, protectionNote, protectionSwitch, toggle, trouble } from "./protection";

const installed = () => agentsView.agents().filter((agent) => agent.installed);
const missing = () => agentsView.agents().filter((agent) => !agent.installed);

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
    <View class="@container/protection gap-6">
      <View role="group" accessibilityLabel={t("page.protection")} class="overflow-hidden rounded-(--radius-card) bg-card shadow-sm shadow-shadow-card ring-1 ring-card-border">
        <Head />
        <View class="grid grid-cols-2 @max-[640px]/protection:grid-cols-1">
          <Agents />
          <LocalApi />
        </View>
      </View>
      <If when={agentsView.access() === "authorized" && !agentsView.detectionLabel() && !agentsView.detecting() && !agentsView.problem() && missing().length > 0}>
        <View role="group" accessibilityLabel={t("agents.missing")} class="gap-2 px-6">
          <Text role="header" class="text-base font-semibold text-foreground">{t("agents.missing")}</Text>
          <Text class="max-w-2xl text-pretty text-sm leading-5 text-muted-foreground">{t("agents.about")}</Text>
          <View class="mt-1 grid grid-cols-3 gap-x-6 gap-y-1 @max-[640px]/protection:grid-cols-2 @max-[420px]/protection:grid-cols-1">
            <Each of={missing()} key={({ id }) => id}>
              {(agent) => (
                <PressTarget accessibilityLabel={t("agentRow.agentWebsite", { agent: agent().name })} onPress={() => void openWebsite(agent())} class="-mx-2 min-h-12 flex-row items-center gap-3 rounded-(--radius-item) px-2 hover:bg-muted">
                  <AgentMark id={agent().id} name={agent().name} />
                  <Text class="min-w-0 shrink truncate text-sm text-foreground">{agent().name}</Text>
                  <Icon source={icons.externalLink} size={14} muted />
                </PressTarget>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}

const verifying = () => state().protection.phase.startsWith("verifying") || state().protection.phase === "reconnecting";
/** Nothing goes through protection now, so what depends on it steps back. */
const resting = () => broken() || state().protection.action.operation === "start";

/** The state in large, what it means or what is wrong, the account, and the switch. What is wrong has its one way out in place of the switch. */
function Head() {
  const wrong = () => broken() ? trouble() : undefined;
  const look = () => wrong() ? { band: "bg-warning/8", tile: "bg-warning/16", text: TONE_TEXT[state().protection.tone === "danger" ? "danger" : "warning"], color: toneColor(state().protection.tone === "danger" ? "danger" : "warning"), icon: icons.shieldX }
    : state().protection.phase === "protected" ? { band: "bg-signal/8", tile: "bg-signal/16", text: TONE_TEXT.success, color: toneColor("success"), icon: icons.shieldCheck }
    : { band: "bg-muted", tile: "bg-accent-active", text: "text-foreground", color: token("foreground"), icon: verifying() ? icons.loaderCircle : icons.shieldX };
  const about = () => wrong()?.text ?? protectionNote()?.text ?? (verifying() && state().progress ? `${serviceText(state().progress ?? "")}…` : verifying() ? t("home.offerText") : undefined);
  return (
    <View class={`flex-row items-start gap-4 border-b border-card-border px-6 py-5 ${look().band}`}>
      <View class={`size-12 shrink-0 items-center justify-center rounded-(--radius-card) ${look().tile}`}>
        <View classList={{ "animate-spin motion-reduce:animate-none": verifying() }}><Icon source={look().icon} size={26} color={look().color} /></View>
      </View>
      <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-4 gap-y-3">
        <View role={wrong() ? "alert" : undefined} class={`gap-0.5 ${wrong() ? "w-full" : "min-w-52 flex-1"}`}>
          <View class="flex-row flex-wrap items-baseline gap-x-3">
            <Text accessibilityLiveRegion="polite" class={`text-2xl font-semibold tracking-tight ${look().text}`}>{wrong()?.title ?? serviceText(state().protection.title)}</Text>
            <If when={state().protection.phase === "protected" ? state().protectedSince : undefined}>{(since) => <SessionTime since={since()} />}</If>
          </View>
          <If when={about()}>{(text) => <Text class={`select-text text-pretty text-sm leading-5 ${protectionNote()?.warning ? "text-warning" : "text-muted-foreground"}`}>{text()}</Text>}</If>
        </View>
        <View class="max-w-full flex-row flex-wrap items-center gap-2">
          <If when={wrong()?.act}>{(act) => <Button label={act().label} loading={act().busy} onPress={() => act().run()} />}</If>
          <Button variant={profile() ? "outline" : "primary"} label={profile()?.name ?? t("common.addProfile")} accessibilityLabel={profile() ? t("overview.profile", { profile: profile()?.name ?? "" }) : undefined}
            mark={providerMark(profile()?.provider)} trailingIcon={profile() ? icons.chevronDown : undefined} onPress={() => setPanel(profile() ? "profiles" : "profile-setup")} />
          <If when={profile()}><IconButton ghost size="sm" label={t("common.privacy")} icon={icons.info} onPress={() => setPanel("privacy")} /></If>
          <If when={profile() && !wrong()?.act}>
            <View class="pl-1"><Switch label={t("protection.switch")} checked={protectionSwitch.checked()} disabled={protectionSwitch.disabled()} busy={protectionSwitch.busy()} onToggle={toggle} /></View>
          </If>
        </View>
      </View>
    </View>
  );
}

const PART = "min-w-0 gap-2 px-6 pb-5 pt-4";
const LABEL = "w-20 shrink-0 text-sm text-muted-foreground";

const PartTitle = (props: { title: string; detail?: string }) => (
  <View class="min-h-8 flex-row items-center justify-between gap-3">
    <Text role="header" class={`min-w-0 shrink text-base font-semibold ${resting() ? "text-muted-foreground" : "text-foreground"}`}>{props.title}</Text>
    <If when={props.detail}><Text class="text-sm text-muted-foreground">{props.detail}</Text></If>
  </View>
);

const Agents = () => (
  <View role="group" accessibilityLabel={t("common.agents")} class={PART}>
    <PartTitle title={t("common.agents")} detail={installed().length ? t("agents.connectedCount", { count: installed().filter(({ recorded }) => recorded).length }) : undefined} />
    <If when={agentsView.access() === "authorized"} else={<AccessNotice />}>
      <View class="gap-1">
        <Each of={installed()} key={({ id }) => id}>{(agent) => <AgentLine agent={agent()} />}</Each>
        <If when={!installed().length}>
          <View class="min-h-11 flex-row items-center gap-3">
            <View class="size-8 items-center justify-center rounded-(--radius-mark) bg-muted"><Icon source={icons.bot} muted /></View>
            <Text class="min-w-0 flex-1 text-sm text-muted-foreground">{agentsView.detectionLabel() ?? t(agentsView.problem() ? "overview.agentsUnavailable" : agentsView.detecting() ? "agents.detecting" : "agents.none")}</Text>
          </View>
        </If>
      </View>
    </If>
  </View>
);

function AgentLine(props: { agent: AgentStatus }) {
  const change = () => agentsView.pending()[props.agent.id];
  const on = () => change() ?? props.agent.recorded;
  const locked = () => agentsView.locked() || Boolean(agentsView.detectionLabel()) || change() !== undefined || (!on() && Boolean(props.agent.error));
  return (
    <View class="min-h-11 flex-row items-center gap-3">
      <View classList={{ "opacity-60": resting() }}><AgentMark id={props.agent.id} name={props.agent.name} /></View>
      <Text class={`min-w-0 flex-1 truncate text-base ${resting() ? "text-muted-foreground" : "text-foreground"}`}>{props.agent.name}</Text>
      <If when={change() === undefined ? props.agent.attention ?? props.agent.error : undefined}>{(message) => <AgentAttention agent={props.agent} message={message()} disabled={agentsView.locked()} />}</If>
      {/* Without an account there is nothing to connect it to: that comes first. */}
      <Switch label={t("agentRow.connection", { agent: props.agent.name })} checked={on()} idle={resting()} disabled={locked()} busy={change() !== undefined}
        onToggle={(checked) => { if (!state().profiles.length) setPanel("profile-setup"); else if (!locked()) void setConnection(props.agent, checked); }} />
    </View>
  );
}

function LocalApi() {
  const local = localApi();
  const examples = signal(false);
  const { copy, isCopied } = useCopy();
  const Line = (row: { name: string; value?: string; shown?: string; secret?: boolean; children?: JSX.Element }) => (
    <View class="min-h-11 flex-row items-center gap-3">
      <Text class={LABEL}>{row.name}</Text>
      <View class="min-h-10 min-w-0 flex-1 flex-row items-center rounded-(--radius-control) bg-muted pl-3 pr-1">
        <Text class={`min-w-0 flex-1 text-sm ${row.secret && !local.tokenVisible() ? "truncate" : "py-1.5"} ${row.value ? "select-text font-mono" : ""} ${row.value && !resting() ? "text-foreground" : "text-muted-foreground"}`}>{row.shown ?? t("common.unavailable")}</Text>
        {row.children}
        <If when={row.value}><IconButton ghost size="sm" label={t("overview.copy", { name: row.name })} icon={isCopied(row.value) ? icons.check : icons.copy} onPress={() => { if (row.value) void copy(row.value, row.secret); }} /></If>
      </View>
    </View>
  );
  const Way = (row: { icon: IconSource; title: string; label?: string; detail: string; onPress: () => void }) => (
    <PressTarget accessibilityLabel={row.label ?? row.title} onPress={row.onPress} class="-mx-2 min-h-11 flex-row items-center gap-3 rounded-(--radius-item) px-2 hover:bg-muted">
      <Text class={LABEL}>{row.title}</Text>
      <Text class={`min-w-0 flex-1 truncate pl-3 text-sm ${resting() ? "text-muted-foreground" : "text-foreground"}`}>{row.detail}</Text>
      <View class="size-8 items-center justify-center"><Icon source={row.icon} size={16} muted /></View>
    </PressTarget>
  );
  return (
    <View role="group" accessibilityLabel={t("common.localApi")} class={`${PART} border-l border-card-border @max-[640px]/protection:border-l-0 @max-[640px]/protection:border-t`}>
      <PartTitle title={t("common.localApi")} />
      <View class="gap-1">
        <Line name={t("common.endpoint")} value={local.ready() ? local.address() : undefined} shown={local.ready() ? local.addressShown() : undefined} />
        <Line secret name={t("common.apiToken")} value={local.token()} shown={local.tokenShown()}>
          <If when={local.token()}><IconButton ghost size="sm" label={t(local.tokenVisible() ? "overview.hideToken" : "overview.showToken")} icon={local.tokenVisible() ? icons.eyeOff : icons.eye} onPress={local.toggleToken} /></If>
        </Line>
        <Way icon={icons.chevronRight} title={t("overview.examples")} label={t("example.title")} detail="JavaScript · Python · cURL" onPress={() => examples.set(true)} />
        <Way icon={icons.settings} title={t("page.settings")} label={t("settings.localApi")} detail={t("settings.localApiAbout")} onPress={() => setPanel("local-api")} />
      </View>
      <If when={examples()}><LocalApiExamples token={local.token()} visible={local.tokenVisible()} onClose={() => examples.set(false)} /></If>
    </View>
  );
}
