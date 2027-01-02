import { cleanup, signal, Text, View } from "nsh";
import { backendUnavailable, protectionPending, report, state, toggleProtection } from "../session";
import { standingOf } from "../../shared/lib/protection";
import { Button, Icon, icons, Muted, Switch, TONE_TEXT, toneColor } from "../ui";
import { elapsed } from "./format";
import { serviceText, t } from "../i18n";

function toggle() {
  void toggleProtection().catch(report);
}

export function SessionTime(props: { since: number; prominent?: boolean }) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 1_000);
  cleanup(() => clearInterval(timer));
  const time = () => elapsed(Math.max(0, Math.floor(now() / 1_000) - props.since));
  return (
    <Text
      class={props.prominent ? "text-2xl font-semibold tracking-tight text-foreground @max-[340px]/session:text-base @max-[256px]/session:text-sm" : "text-xs text-muted-foreground"}
      style={{ fontVariant: ["tabular-nums"] }}
      accessibilityLabel={t("protection.elapsed", { time: time() })}
    >{time()}</Text>
  );
}

/** Without a profile there is nothing to switch yet: the action adds one. */
const setup = () => state().protection.action.operation === "setUpProfile" && state().protection.action.enabled;

/** Protection as the user has to take it. Without the background service nothing it said before holds. */
export const standing = () => backendUnavailable() ? "stuck" : standingOf(state().protection.phase);

/** The service's words for it. It cannot tell that it has stopped itself, and the last it said may have been that it reconnects. */
const stopped = () => backendUnavailable() && !state().appOutdated;
export const protectionTitle = () => stopped() ? t("service.serviceStoppedTitle") : serviceText(state().protection.title, state().protection.titleCode);

export const protectionTone = () => stopped() ? "danger" : state().protection.tone;

/** The one switch of Protection, wherever it stands. It is green only while protected, also where it is on to be stopped. */
export function ProtectionSwitch(props: { small?: boolean }) {
  const action = () => state().protection.action;
  return (
    <If when={!setup()}>
      <Switch label={t("protection.switch")} checked={action().operation === "stop"} small={props.small} waiting={standing() !== "protected"}
        disabled={!action().enabled || protectionPending()} busy={protectionPending()} onToggle={toggle} />
    </If>
  );
}

export function ProtectionStatus(props: { card?: boolean }) {
  const protection = () => state().protection;
  const active = () => protection().phase === "protected";
  const verifying = () => protection().phase === "verifying" || protection().phase === "verifyingConfiguration";
  const statusIcon = () => active() ? icons.shieldCheck
    : stopped() ? icons.shieldX
    : protection().phase === "reconnecting" ? icons.refreshCw
    : verifying() || protection().phase === "starting" ? icons.loaderCircle
    : icons.shieldX;
  return (
    <View class={props.card ? "flex-row items-center justify-between gap-3" : "max-w-full flex-row items-center gap-2"}>
      <View class={props.card ? "min-w-0 flex-1 gap-3" : "min-w-0 shrink items-end"}>
        <View class={props.card ? "min-h-8 flex-row items-center gap-2" : "flex-row items-center gap-1.5"}>
          <Icon source={statusIcon()} size={props.card ? undefined : 14} color={toneColor(protectionTone())} />
          <If when={props.card} else={
            <Text accessibilityLiveRegion="polite" class={`min-w-0 shrink text-xs font-semibold ${TONE_TEXT[protectionTone()]}`}>{protectionTitle()}</Text>
          }>
            <Text class="text-base font-semibold text-foreground">{t("common.status")}</Text>
          </If>
        </View>
        <If when={props.card}>
          <Text accessibilityLiveRegion="polite" class={`text-2xl font-semibold tracking-tight ${TONE_TEXT[protectionTone()]}`}>{protectionTitle()}</Text>
        </If>
        <If when={props.card && protection().phase === "verificationFailed" && state().reconnecting}><Muted text={t("protection.retrying")} /></If>
        <If when={props.card && verifying() && state().progress}><Muted text={`${serviceText(state().progress ?? "", state().progressCode)}…`} /></If>
        <If when={!props.card && active() ? state().protectedSince : undefined}>
          {(since) => <SessionTime since={since()} />}
        </If>
      </View>
      <If when={!props.card && setup()}>
        <Button label={serviceText(protection().action.label, protection().action.labelCode)} disabled={protectionPending()} onPress={toggle} />
      </If>
      <If when={!setup() && (!props.card || state().backendConnected !== false)}>
        <View class="min-h-8 justify-center" classList={{ "self-start": !!props.card }}>
          <ProtectionSwitch />
        </View>
      </If>
    </View>
  );
}
