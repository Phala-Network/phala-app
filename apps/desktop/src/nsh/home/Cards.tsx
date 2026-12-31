// How the home shows what data.ts knows: one card each for protection, the coding tools,
// the address for other apps, and usage. Only the look is here.
import { signal, Text, View, type JSX } from "nsh";
import type { ChatParts } from "../chat/surround";
import { AccessNotice, AgentAttention } from "../pages/agent-row";
import { agentsView } from "../pages/agents";
import { LocalApiExamples } from "../pages/local-api-examples";
import { useCopy } from "../pages/use-copy";
import { backendUnavailable, navigate, setPanel, state, titleOf } from "../session";
import { AgentMark, BrandMark, Button, Icon, IconButton, icons, PressTarget, providerMark, StartCard, StartCards, StartFact, StartNote, Switch, TONE_TEXT } from "../ui";
import type { ConfidentialProfile } from "../../shared/contracts";
import { t } from "../i18n";
import { connect, isChosen, localApi, offer, offerDismissal, paidUsage, paying, profile, protectionNote, protectionSwitch, sessionUsage, situation, toggle, tools, trouble, type UsageFacts } from "./data";
import { stateWord } from "./state";

const ROW = "min-h-8 -mx-1.5 flex-row items-center gap-2 rounded-(--radius-nav) px-1.5";

/**
 * `chat` is what Chat has to put here. Who never set the proxy up, or has no tool in it, sees what
 * is left to spend and one offer: switches that do nothing yet come with what they switch.
 */
export function Cards(props: { chat?: ChatParts }) {
  const { dismissed, dismiss } = offerDismissal();
  const plan = () => <If when={props.chat?.plan}>{(card) => <>{card()()}</>}</If>;
  const New = () => (
    <If when={props.chat && dismissed()} else={
      <If when={dismissed() !== undefined}><StartCards count={2}>{plan()}<Offer wide={!props.chat?.plan} onDismiss={props.chat && dismiss} /></StartCards></If>
    }>
      <StartCards count={2}>{props.chat?.start()}{plan()}</StartCards>
    </If>
  );
  return <>
    <If when={situation() === "loading"}>
      <StartCards count={4}><Each of={[1, 2, 3, 4]}>{() => <View class="min-h-48 rounded-(--radius-group) border border-card-border" />}</Each></StartCards>
    </If>
    <If when={situation() === "new"}><New /></If>
    <If when={situation() === "idle"}><StartCards count={2}><Usage /><Offer /></StartCards></If>
    <If when={situation() === "ready" || situation() === "trouble"}>
      <StartCards count={situation() === "trouble" ? 3 : 4}>
        <If when={situation() === "trouble"} else={<Protection />}><Trouble /></If>
        <Tools />
        <LocalApi />
        <Usage />
      </StartCards>
    </If>
  </>;
}

function Offer(props: { wide?: boolean; onDismiss?: () => void }) {
  return (
    <StartCard wide={props.wide} title={titleOf("agents")} onOpen={() => navigate("agents")}>
      <View class="grow flex-row flex-wrap items-center gap-3">
        <View class="min-w-52 flex-1 gap-1">
          <Text class="text-sm font-medium text-foreground">{offer.title()}</Text>
          <StartNote text={t("home.offerText")} />
        </View>
        <View class="flex-row flex-wrap gap-2">
          <If when={offer.needsAccount()} else={<>
            <If when={offer.tool()}>{(agent) => <Button label={t("home.connect", { agent: agent().name })} disabled={agentsView.locked()} onPress={() => connect(agent(), true)} />}</If>
            <Button variant="ghost" label={t("home.turnOn")} disabled={protectionSwitch.disabled()} onPress={toggle} />
          </>}>
            <Button variant={props.onDismiss ? "outline" : "primary"} label={t("common.addProfile")} onPress={() => setPanel("profile-setup")} />
            <If when={props.onDismiss}>{(dismiss) => <Button variant="ghost" label={t("home.notNow")} onPress={() => dismiss()()} />}</If>
          </If>
        </View>
      </View>
    </StartCard>
  );
}

const ProtectionSwitch = () => (
  <Switch label={t("protection.switch")} checked={protectionSwitch.checked()} disabled={protectionSwitch.disabled()} busy={protectionSwitch.busy()} onToggle={toggle} />
);

/** Which account the agents use. */
function Profile() {
  return (
    <PressTarget accessibilityLabel={t("overview.profile", { profile: profile()?.name ?? "" })} onPress={() => setPanel("profiles")} class={`${ROW} hover:bg-muted`}>
      <If when={providerMark(profile()?.provider)}>{(mark) => <BrandMark source={mark()} />}</If>
      <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{profile()?.name ?? ""}</Text>
      <Icon source={icons.chevronDown} size={12} muted />
    </PressTarget>
  );
}

function Protection() {
  return (
    <StartCard title={t("home.protection")} openLabel={t("common.privacy")} onOpen={() => setPanel("privacy")}>
      <StartFact live text={stateWord().text} class={TONE_TEXT[stateWord().tone]}><ProtectionSwitch /></StartFact>
      <Profile />
      <If when={protectionNote()}>{(note) => <If when={note().warning} else={<StartNote text={note().text} />}><Text class="text-xs text-warning">{note().text}</Text></If>}</If>
    </StartCard>
  );
}

/** In place of Protection when something is wrong: across the row, with the cause and the way out. */
function Trouble() {
  return (
    <StartCard wide title={t("home.protection")} openLabel={t("common.privacy")} onOpen={() => setPanel("privacy")}>
      <View class="flex-row flex-wrap items-center gap-3">
        <View role="alert" class="min-w-52 flex-1 gap-0.5">
          <Text class={`text-base font-semibold ${TONE_TEXT[state().protection.tone]}`}>{trouble().title}</Text>
          <Text class="select-text text-pretty text-sm leading-5 text-muted-foreground">{trouble().text}</Text>
        </View>
        <If when={trouble().act} else={<ProtectionSwitch />}>
          {(act) => <Button variant="primary" icon={icons.refreshCw} label={act().label} loading={act().busy} onPress={() => act().run()} />}
        </If>
      </View>
      <If when={!backendUnavailable() && profile()}><View class="self-start"><Profile /></View></If>
    </StartCard>
  );
}

function Tools() {
  return (
    <StartCard title={titleOf("agents")} onOpen={() => navigate("agents")}>
      <If when={agentsView.access() === "authorized"} else={<AccessNotice />}>
        <StartFact text={tools.fact()} />
        <Each of={tools.shown()} key={({ id }) => id}>
          {(agent) => (
            <View class="min-h-8 flex-row flex-wrap items-center gap-2">
              <AgentMark compact id={agent().id} name={agent().name} />
              <Text class="min-w-16 flex-1 truncate text-sm text-foreground">{agent().name}</Text>
              <If when={agent().attention ?? agent().error} else={
                <Switch label={t("agentRow.connection", { agent: agent().name })} checked={isChosen(agent())} disabled={agentsView.locked()}
                  busy={agent().id in agentsView.pending()} onToggle={(on) => connect(agent(), on)} />
              }>
                {(message) => <AgentAttention agent={agent()} message={message()} disabled={agentsView.locked()} />}
              </If>
            </View>
          )}
        </Each>
        <If when={tools.empty()}>{(text) => <StartNote text={text()} />}</If>
        <If when={tools.next()}>
          {(agent) => (
            <PressTarget disabled={agentsView.locked()} onPress={() => connect(agent(), true)} class={`${ROW} hover:bg-muted disabled:opacity-50`}>
              <View class="size-6 items-center justify-center"><Icon source={icons.plus} muted /></View>
              <Text class="min-w-0 flex-1 truncate text-sm text-foreground">{t("home.connect", { agent: agent().name })}</Text>
            </PressTarget>
          )}
        </If>
      </If>
    </StartCard>
  );
}

function LocalApi() {
  const local = localApi();
  const examples = signal(false);
  const { copy, isCopied } = useCopy();
  const Copy = (row: { name: string; value?: string; shown?: string; secret?: boolean; children?: JSX.Element }) => (
    <View class="justify-center">
      <PressTarget accessibilityLabel={t(row.value ? "overview.copy" : "overview.unavailable", { name: row.name })} disabled={!row.value}
        onPress={() => { if (row.value) void copy(row.value, row.secret); }} class={`${ROW} hover:bg-muted disabled:opacity-60`}>
        <View class="min-w-0 flex-1" classList={{ "pr-6": !!row.children }}>
          <Text role={isCopied(row.value) ? "status" : undefined} class={`text-xs ${isCopied(row.value) ? "text-success" : "text-muted-foreground"}`}>{isCopied(row.value) ? t("common.copied") : row.name}</Text>
          <Text class="truncate font-mono text-xs text-foreground">{row.shown ?? "—"}</Text>
        </View>
        <If when={row.value}><Icon source={isCopied(row.value) ? icons.check : icons.copy} size={14} muted /></If>
      </PressTarget>
      {/* It has its own focus, in the room left before the sign for copying. */}
      <If when={row.children && row.value}><View class="absolute right-4">{row.children}</View></If>
    </View>
  );
  return (
    <StartCard title={t("home.otherApps")} openLabel={t("settings.localApi")} onOpen={() => setPanel("local-api")}>
      <StartFact text={local.fact()} />
      <Copy name={t("common.endpoint")} value={local.address()} shown={local.addressShown()} />
      <Copy secret name={t("common.apiToken")} value={local.token()} shown={local.tokenShown()}>
        <IconButton ghost size="sm" label={t(local.tokenVisible() ? "overview.hideToken" : "overview.showToken")} icon={local.tokenVisible() ? icons.eyeOff : icons.eye} onPress={local.toggleToken} />
      </Copy>
      <PressTarget accessibilityLabel={t("example.title")} onPress={() => examples.set(true)} class={`${ROW} hover:bg-muted`}>
        <Text class="min-w-0 flex-1 text-sm text-foreground">{t("overview.examples")}</Text>
        <Icon source={icons.chevronRight} size={12} muted />
      </PressTarget>
      <If when={examples()}><LocalApiExamples token={local.token()} visible={local.tokenVisible()} onClose={() => examples.set(false)} /></If>
    </StartCard>
  );
}

const Usage = () => <If when={paying()} else={<UsageCard usage={sessionUsage()} />}>{(paid) => <PaidUsage profile={paid()} />}</If>;

function PaidUsage(props: { profile: ConfidentialProfile }) {
  const usage = paidUsage(() => props.profile);
  return <UsageCard usage={usage()} />;
}

function UsageCard(props: { usage: UsageFacts }) {
  return (
    <StartCard title={t("page.usage")} onOpen={() => navigate("usage")}>
      <StartFact text={props.usage.fact}>
        <If when={props.usage.billing}>{(open) => <IconButton ghost size="sm" label={t("profile.billing")} icon={icons.creditCard} onPress={() => open()()} />}</If>
      </StartFact>
      <If when={props.usage.note}>{(note) => <StartNote text={note()} />}</If>
      <StartNote text={props.usage.session} />
    </StartCard>
  );
}
