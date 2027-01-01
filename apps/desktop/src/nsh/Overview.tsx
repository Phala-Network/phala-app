import { computed, resource, Scroll, signal, Text, View, type JSX } from "nsh";
import { SERVICE_PROVIDERS, type AccountBalance, type AppState, type ConfidentialProfile, type VerificationCheck } from "../shared/contracts";
import { api, backendUnavailable, capabilities, navigate, protectionPending, report, setPanel, state, toggleProtection } from "./session";
import { Button, providerMark, CardHeader, Divider, Empty, Hint, Icon, IconButton, icons, LeadText, LIT, StateLabel, SURFACE, PressTarget } from "./ui";
import { clientKeyView } from "./client-key";
import { maskClientKey } from "../shared/lib/format";
import { formatCount } from "../shared/lib/intl";
import { useCopy } from "./pages/use-copy";
import { balanceText, confirmedBilling, followBalance, moneyLeft, showsPlan, usedUpPlan, weeklyUsage } from "./pages/account-balance";
import { agentsView } from "./pages/agents";
import { AccessNotice, AgentRow } from "./pages/agent-row";
import { LocalApiExamples } from "./pages/local-api-examples";
import { ProtectionStatus, SessionTime } from "./pages/protection";
import { ServiceDownButton, ServiceDownReason } from "./pages/service-down";
import { formatMediaUsage, formatMoney, formatTokens } from "./pages/format";
import { receiptSheet, UsageList } from "./pages/receipt";
import { isKey, serviceReason, t } from "./i18n";

function activeProfile(current: AppState): ConfidentialProfile | undefined {
  return current.profiles.find((profile) => profile.id === current.activeProfileId);
}

function checkSubject(check: VerificationCheck): string {
  const key = `overview.check.${check.id}`;
  return isKey(key) ? t(key) : check.title;
}

// Reserve the space for a wrapping balance and media totals before they arrive.
const SUMMARY_CARD = `${SURFACE} min-h-[200px]`;

/** Protection, the current session, the Local API, agents and the latest requests at a glance. */
export function Overview(props: { /** The app has Chat, too, which this page is not about. */ besideChat?: boolean }): JSX.Element {
  const receipt = receiptSheet();
  const client = clientKeyView();
  const examplesOpen = signal(false);
  const protectedNow = () => state().protection.phase === "protected";
  const backendDown = () => state().backendConnected === false;
  const available = () => protectedNow() && Boolean(state().proxyUrl);
  const sessionShown = () => protectedNow() || state().sessionActive || state().reconnecting;
  const recent = () => sessionShown() ? state().activity.slice(0, 10) : [];
  const previewAgents = () => agentsView.agents().filter((agent) => agent.installed).slice(0, 3);
  const recentEmpty = () => backendDown()
    ? t("overview.waitService")
    : state().protection.action.operation === "stop" || state().sessionActive ? t("overview.noRequests") : t("overview.startFirst");
  return (
    <View class="@container/overview gap-4">
      <View class="grid grid-cols-2 gap-4 @max-[600px]/overview:grid-cols-1">
        <StatusCard besideChat={props.besideChat} />
        <If when={state().profiles.length === 0 && !backendDown()} else={<SessionSummary active={sessionShown()} />}>
          <GettingStarted />
        </If>
        <View class={`@container/local ${SURFACE}`}>
          <CardHeader
            title={t("common.localApi")}
            adornment={
              <View class="min-w-24">
                <StateLabel tone={available() ? "success" : "neutral"} text={available() ? t("overview.available") : t("common.unavailable")} />
              </View>
            }
            action={<View class="-mr-2 pointer-coarse:mr-[calc(-4px-var(--touch-over))]"><IconButton ghost size="sm" label={t("settings.localApi")} icon={icons.settings} onPress={() => setPanel("local-api")} /></View>}
          />
          <LocalApiPanel visible={client.visible()} onToggle={client.toggle} token={client.key() || undefined} onExamples={() => examplesOpen.set(true)} />
        </View>
        <If when={capabilities.agents}>
          <View class={`@container/agents ${SURFACE}`}>
            <CardHeader title={t("common.agents")} action={
              <View class="-mr-3"><Button label={t("common.viewAll")} accessibilityLabel={t("overview.allAgents")} variant="ghost" trailingIcon={icons.chevronRight} onPress={() => navigate("agents")} /></View>
            } />
            <View class="min-h-40 grow @max-[340px]/agents:min-h-52">
              <If when={agentsView.access() === "authorized"} else={<AccessNotice />}>
                <If when={previewAgents().length > 0} else={
                  <View class="grow justify-center">
                    <Empty text={agentsView.problem() ? t("overview.agentsUnavailable") : agentsView.detecting() ? t("agents.detecting") : t("agents.none")} />
                  </View>
                }>
                  <Each of={previewAgents()} key={(agent) => agent.id}>
                    {(agent, index) => (
                      <View class="grow max-h-20">
                        <If when={index() > 0}><Divider /></If>
                        <AgentRow compact agent={agent()} detectionLabel={agentsView.detectionLabel()} disabled={agentsView.locked() || Boolean(agentsView.detectionLabel())} />
                      </View>
                    )}
                  </Each>
                </If>
              </If>
            </View>
          </View>
        </If>
      </View>
      <View class={`@container/history ${SURFACE} gap-1.5`}>
        <CardHeader title={t("overview.recent")} action={
          <View class="-mr-3"><Button label={t("common.viewAll")} accessibilityLabel={t("overview.allUsage")} variant="ghost" trailingIcon={icons.chevronRight} onPress={() => navigate("usage")} /></View>
        } />
        {/* Keep the card steady as records arrive. Compact rows need more lines. */}
        <Scroll class="h-[211px] @max-[720px]/history:h-[252px] @max-[480px]/history:h-[284px]" contentClass="grow">
          <If when={recent().length > 0} else={
            <View class="grow justify-center"><Empty text={recentEmpty()} /></View>
          }>
            <UsageList items={recent()} onOpen={receipt.open} />
          </If>
        </Scroll>
      </View>
      {receipt.view()}
      <If when={examplesOpen()}>
        <LocalApiExamples token={client.key() || undefined} visible={client.visible()} onClose={() => examplesOpen.set(false)} />
      </If>
    </View>
  );
}

/**
 * Protection's state and switch, why verification failed or the service is
 * down and the way out, the active profile and its account balance.
 */
function StatusCard(props: { besideChat?: boolean }): JSX.Element {
  const protection = () => state().protection;
  const protectedNow = () => protection().phase === "protected";
  const profile = () => activeProfile(state());
  // A signed-in account always has a balance; an API key's only while it is in use.
  const balanceProfile = () => {
    const current = profile();
    return current && (current.auth.kind === "oauth" || (protectedNow() && current.credentialSaved)) ? current : undefined;
  };
  const failedCheck = () => protection().phase === "verificationFailed" ? state().checks.find((check) => check.status === "fail") : undefined;
  // A check can pass with a caveat, such as a TCB status that needs attention.
  const warning = () => protectedNow() ? state().checks.find((check) => check.status === "pass" && check.warning)?.warning : undefined;
  const backendDown = () => state().backendConnected === false;
  return (
    <View
      role="region"
      accessibilityLabel={t("overview.status")}
      class={SUMMARY_CARD}
    >
      <ProtectionStatus card />
      <If when={props.besideChat}><Text class="text-sm leading-5 text-muted-foreground">{t("overview.besideChat")}</Text></If>
      <If when={failedCheck()}>
        {(check) => (
          <View class="gap-0.5">
            <Text class="text-xs font-medium text-foreground">{t("overview.checkFailed", { check: checkSubject(check()) })}</Text>
            <Text class="select-text text-xs text-muted-foreground">{check().detail}</Text>
          </View>
        )}
      </If>
      <If when={warning()}>
        <Text class="text-xs text-warning">{t("overview.warning", { text: warning() ?? "" })}</Text>
      </If>
      <If when={protection().phase === "apiKeyRequired" ? profile() : undefined}>
        {(current) => <ProfileProblem text={t(SERVICE_PROVIDERS[current().provider].accountLogin ? "overview.keyMissingSignIn" : "overview.keyMissing", { profile: current().name })} />}
      </If>
      <If when={protection().phase === "interrupted" ? state().error : undefined}>
        {(error) => (
          <Problem text={serviceReason(error(), state().errorCode)}>
            <If when={protection().action.operation === "start" && protection().action.enabled}>
              <Button label={t("common.retry")} loading={protectionPending()} onPress={() => void toggleProtection()} />
            </If>
          </Problem>
        )}
      </If>
      <If when={protection().phase === "localApiUnavailable" && !backendUnavailable() ? state().endpointError : undefined}>
        {(error) => (
          <Problem text={serviceReason(error(), state().endpointErrorCode)}>
            <Button label={t("settings.localApi")} onPress={() => setPanel("local-api")} />
          </Problem>
        )}
      </If>
      <If when={backendUnavailable()}><ServiceDownReason /></If>
      <View class="mt-auto flex-row flex-wrap items-center justify-between gap-2">
        <If when={backendDown()} else={
          <>
            <View class="max-w-full flex-row items-center gap-2">
              <View class="shrink">
                <Button
                  variant={profile() ? "outline" : "primary"}
                  label={profile()?.name ?? t("common.addProfile")}
                  accessibilityLabel={profile() ? t("overview.profile", { profile: profile()?.name ?? "" }) : t("common.addProfile")}
                  mark={providerMark(profile()?.provider)}
                  icon={profile() ? undefined : icons.plus}
                  trailingIcon={profile() ? icons.chevronDown : undefined}
                  onPress={() => setPanel(profile() ? "profiles" : "profile-setup")}
                />
              </View>
              <IconButton ghost size="sm" label={t("common.privacy")} icon={icons.info} onPress={() => setPanel("privacy")} />
            </View>
            <If when={balanceProfile()}>
              {(shown) => <AccountBalanceValue profile={shown()} enabled={protectedNow()} />}
            </If>
          </>
        }>
          <If when={backendUnavailable()}><ServiceDownButton /></If>
        </If>
      </View>
    </View>
  );
}

/**
 * The active profile's balance or subscription usage, read again each minute
 * while protection is on. Pressing a balance opens billing where the
 * distribution allows account portal links.
 */
function AccountBalanceValue(props: { profile: ConfidentialProfile; enabled: boolean }): JSX.Element {
  const identity = computed(() => {
    const profile = props.profile;
    return props.enabled ? JSON.stringify([profile.id, profile.credentialRef, profile.remoteUrl, profile.auth]) : false;
  });
  const balances = resource(identity, async (key) => ({
    key, value: await api.getAccountBalance({ kind: "profile", profileId: props.profile.id }),
  }));
  const reported = () => balances()?.key === identity() ? balances()?.value : undefined;
  const confirmed = confirmedBilling(identity, reported);
  const balance = (): AccountBalance | null | undefined => {
    const value = reported();
    const billing = confirmed();
    return value && { ...value, funding: value.funding ?? billing?.funding ?? null, overflowToCredits: value.overflowToCredits ?? billing?.overflowToCredits ?? null };
  };
  const usedUp = () => { const value = balance(); return value && usedUpPlan(props.profile, value); };
  followBalance(() => props.enabled, balances);
  const scopeSlug = (value: AccountBalance) => props.profile.provider === "phala" ? value.scope.workspaceSlug : value.scope.organizationSlug;
  const billingLink = (value: AccountBalance) => capabilities.accountPortalLinks && value.canTopUp && Boolean(scopeSlug(value));
  const amount = (value: AccountBalance) => {
    const left = moneyLeft(props.profile, value);
    return left === undefined ? undefined : formatMoney(left);
  };
  const openBilling = async (value: AccountBalance) => {
    const slug = scopeSlug(value);
    if (!slug || !value.canTopUp) return;
    try {
      await api.openTopUp(props.profile.provider, slug);
    } catch (error) {
      report(error);
    }
  };
  return (
    <If when={balance()}>
      {(value) => (
        <If when={showsPlan(props.profile, value())} else={
          <View tooltip={amount(value()) && value().grantedUsd != null && Number(value().grantedUsd) > 0 ? <Hint label={t("overview.promo", { amount: formatMoney(Number(value().grantedUsd)) })} /> : undefined}>
            <If when={billingLink(value())} else={
              <Text class="text-sm text-muted-foreground">{balanceText(props.profile, value())}</Text>
            }>
              <Button label={amount(value()) ?? balanceText(props.profile, value())} onPress={() => void openBilling(value())} />
            </If>
          </View>
        }>
          <If when={usedUp()} else={
            <If when={props.profile.provider === "phala" || value().subscriptionInactive || value().usedPercent != null ? weeklyUsage(value(), props.profile.provider) : undefined}>
              {(usage) => <Text class="min-w-32 flex-1 text-xs text-muted-foreground">{usage()}</Text>}
            </If>
          }>
            {(plan) => (
              <If when={plan().paysOn} else={
                <ProfileProblem text={plan().text} onBilling={plan().empty && billingLink(value()) ? () => void openBilling(value()) : undefined} />
              }>
                <Text class="w-full text-xs text-muted-foreground">{plan().text}</Text>
              </If>
            )}
          </If>
        </If>
      )}
    </If>
  );
}

/** What keeps the requests of the active profile from being answered, with the way out: its billing page or its settings. */
function ProfileProblem(props: { text: string; onBilling?: () => void }): JSX.Element {
  return (
    <View role="status" class="w-full flex-row flex-wrap items-center justify-between gap-2">
      <Text class="min-w-48 flex-1 text-xs text-warning">{props.text}</Text>
      <Button label={props.onBilling ? t("profile.billing") : t("overview.openProfile")} onPress={() => props.onBilling ? props.onBilling() : setPanel("profile-setup")} />
    </View>
  );
}

/** What the service says is wrong, beside the way out if there is one. */
function Problem(props: { text: string; children?: JSX.Element }): JSX.Element {
  return (
    <View role="status" class="w-full flex-row flex-wrap items-center justify-between gap-2">
      <Text class="min-w-48 flex-1 select-text text-xs text-muted-foreground">{props.text}</Text>
      {props.children}
    </View>
  );
}

const LOCAL_ROW = `-mx-2 my-1 min-h-11 flex-row items-center rounded-(--radius-item) px-2 ${LIT}`;
const LOCAL_FIELDS = "min-w-0 flex-1 flex-row items-center gap-2 @max-[340px]/local:flex-col @max-[340px]/local:items-stretch @max-[340px]/local:gap-1";
const LOCAL_LABEL = "w-20 text-sm text-muted-foreground @max-[340px]/local:text-xs";

/** Keep the labels and trailing copy actions aligned with the examples link. */
function LocalApiPanel(props: { token?: string; visible: boolean; onToggle: () => void; onExamples: () => void }): JSX.Element {
  const { copy, isCopied } = useCopy();
  return (
    <View class="grow min-h-40 @max-[340px]/local:min-h-52">
      <CopyRow title={t("common.endpoint")} value={state().proxyUrl} copied={isCopied(state().proxyUrl)} onCopy={(value) => void copy(value)} />
      <Divider />
      <CopyRow
        title={t("common.apiToken")}
        value={props.token}
        masked={!props.visible}
        copied={isCopied(props.token)}
        onCopy={(value) => void copy(value, true)}
      >
        <IconButton ghost size="sm" label={props.visible ? t("overview.hideToken") : t("overview.showToken")} icon={props.visible ? icons.eyeOff : icons.eye} disabled={!props.token} onPress={props.onToggle} />
      </CopyRow>
      <Divider />
      <View class="min-h-12 flex-1">
        <PressTarget class={`grow ${LOCAL_ROW}`} accessibilityLabel={t("example.title")} onPress={props.onExamples}>
          <View class={LOCAL_FIELDS}>
            <Text class={LOCAL_LABEL}>{t("overview.examples")}</Text>
            <Text class="min-w-0 shrink text-sm text-foreground">JavaScript · Python · cURL</Text>
          </View>
          <Icon source={icons.chevronRight} size={16} muted />
        </PressTarget>
      </View>
    </View>
  );
}

function CopyRow(props: { title: string; value?: string; masked?: boolean; copied: boolean; onCopy: (value: string) => void; children?: JSX.Element }): JSX.Element {
  const shown = () => props.masked && props.value ? maskClientKey(props.value) : props.value;
  return (
    <View class="min-h-12 flex-1 justify-center" classList={{ "@max-[256px]/local:min-h-[88px]": props.masked !== undefined }}>
      <PressTarget
        accessibilityLabel={t(props.value ? "overview.copy" : "overview.unavailable", { name: props.title })}
        disabled={!props.value}
        onPress={() => { if (props.value) props.onCopy(props.value); }}
        class={`grow ${LOCAL_ROW}`}
      >
        <View class={LOCAL_FIELDS} classList={{ "pr-12 pointer-coarse:pr-14": props.masked !== undefined }}>
          <If when={props.copied} else={<Text class={LOCAL_LABEL}>{props.title}</Text>}>
            <Text role="status" class="w-20 text-sm text-success @max-[340px]/local:text-xs">{t("common.copied")}</Text>
          </If>
          <Text class={`min-w-0 shrink font-mono text-foreground ${props.masked === false ? "text-xs leading-[14px]" : "text-sm"}`}>{shown() ?? t("common.unavailable")}</Text>
        </View>
        <If when={props.value}>
          <Icon source={props.copied ? icons.check : icons.copy} size={16} muted />
        </If>
      </PressTarget>
      {/* The eye has its own focus target in the space reserved before Copy. */}
      <If when={props.masked !== undefined}>
        <View class="absolute right-6">{props.children}</View>
      </If>
    </View>
  );
}

/**
 * First-run steps in place of the empty session summary: what to do, in
 * order, beside the status card's Add Profile… button.
 */
function GettingStarted(): JSX.Element {
  const steps = () => [
    { step: t("overview.step.profile"), text: t("overview.step.profileText") },
    { step: t("overview.step.start"), text: t("overview.step.startText") },
    ...capabilities.agents ? [{ step: t("overview.step.connect"), text: t("overview.step.connectText") }] : [],
  ];
  return (
    <View class={`${SUMMARY_CARD} gap-2`}>
      <CardHeader title={t("overview.getStarted")} />
      <View class="gap-2">
        <Each of={steps()} key="index">
          {(step, index) => (
            <View class="flex-row gap-1.5">
              <Text class="w-5 text-sm font-semibold text-muted-foreground">{`${index() + 1}.`}</Text>
              <LeadText class="text-sm" text={t("overview.step", step())} />
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

function SessionSummary(props: { active: boolean }): JSX.Element {
  const summary = () => state().sessionUsage;
  const media = () => props.active ? formatMediaUsage(summary()) : "";
  return (
    <View class={`@container/session ${SUMMARY_CARD}`}>
      <View class="gap-3 @max-[340px]/session:flex-row @max-[340px]/session:items-center @max-[340px]/session:justify-between">
        <View class="min-h-8 shrink flex-row items-center gap-2">
          <View class="@max-[256px]/session:hidden"><Icon source={icons.chartNoAxesColumn} size={18} muted /></View>
          <Text class="shrink text-base font-semibold text-foreground">{t("overview.session")}</Text>
        </View>
        <If when={state().protection.phase === "protected" ? state().protectedSince : undefined}>
          {(since) => <SessionTime since={since()} prominent />}
        </If>
      </View>
      <View role="group" accessibilityLabel={t("overview.sessionUsage")} class="mt-auto gap-2">
        <If when={media()}>{(text) => <Text class="text-xs text-muted-foreground">{text()}</Text>}</If>
        <View class="grid grid-cols-[1fr_1px_1fr_1px_1.65fr] gap-2 @max-[340px]/session:grid-cols-1 @max-[340px]/session:gap-1">
          <SessionFigure label={t("common.requests")} value={props.active ? formatCount(summary().requests) : "—"} />
          <View class="w-px bg-border @max-[340px]/session:hidden" />
          <SessionFigure label={t("common.tokens")} value={props.active ? formatTokens(summary().inputTokens + summary().outputTokens) : "—"} />
          <View class="w-px bg-border @max-[340px]/session:hidden" />
          <SessionFigure label={t("common.cost")} value={props.active ? formatMoney(summary().costUsd) : "—"} />
        </View>
      </View>
    </View>
  );
}

function SessionFigure(props: { label: string; value: string }) {
  return (
    <View class="min-w-0 justify-end gap-1 @max-[340px]/session:flex-row @max-[340px]/session:items-center @max-[340px]/session:justify-between">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text class="shrink text-2xl font-semibold tracking-tight text-foreground @max-[388px]/session:text-xl @max-[340px]/session:text-base" style={{ fontVariant: ["tabular-nums"] }}>{props.value}</Text>
    </View>
  );
}
