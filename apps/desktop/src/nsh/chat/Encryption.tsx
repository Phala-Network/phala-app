// The lock of a conversation or a reply, and the sheet that explains it.
import { signal, Text, View } from "nsh";
import type { Tone } from "../../shared/contracts";
import { Icon, icons, Muted, PressTarget, Sheet, toneColor, TONE_TEXT, type IconSource } from "../ui";
import type { Verification } from "./engine/types";
import { t } from "./i18n";

const STATES: Record<Verification["state"], { icon: IconSource; tone: Tone }> = {
  verifying: { icon: icons.shield, tone: "neutral" },
  verified: { icon: icons.lock, tone: "success" },
  failed: { icon: icons.shieldX, tone: "danger" },
  unreachable: { icon: icons.shield, tone: "warning" },
};

export function EncryptionLock(props: {
  verification: Verification;
  scope: "conversation" | "reply";
  /** Says that the state shown is sample data. */
  sample?: string;
  /** Only the icon, where room is short. */
  compact?: boolean;
}) {
  const open = signal(false);
  const state = () => STATES[props.verification.state];
  const label = () => t(`lock.${props.verification.state}`);
  // What is known about a reply: the service compares the receipt with the text, and this
  // device checks the service and the receipt. The texts say no more than that.
  const about = (part: "title" | "text") => t(`${props.scope === "reply" ? "reply" : "channel"}.${props.verification.state}.${part}`);
  return (
    <>
      <PressTarget
        accessibilityLabel={t(props.scope === "reply" ? "lock.aboutReply" : "lock.aboutConversation", { state: label() })}
        onPress={() => open.set(true)}
        class="min-h-8 pointer-coarse:min-h-11 shrink-0 flex-row items-center gap-1.5 rounded-full px-2 hover:bg-muted active:bg-muted"
      >
        <Icon source={state().icon} size={14} color={toneColor(state().tone)} />
        <If when={!props.compact || props.verification.state !== "verified"}>
          <Text class={`text-xs font-medium ${TONE_TEXT[state().tone]}`}>{label()}</Text>
        </If>
      </PressTarget>
      <If when={open()}>
        <Sheet open title={about("title")} onClose={() => open.set(false)}>
          <View class="gap-3">
            <View class="flex-row gap-3">
              <View class="pt-0.5"><Icon source={state().icon} size={20} color={toneColor(state().tone)} /></View>
              <Text class="min-w-0 flex-1 text-sm leading-6 text-foreground">{about("text")}</Text>
            </View>
            <If when={props.verification.detail}>{(detail) => <Muted text={detail()} />}</If>
            <If when={props.sample}>{(sample) => (
              <View class="rounded-(--radius-group) bg-muted px-3 py-2"><Text class="text-sm font-medium text-foreground">{sample()}</Text></View>
            )}</If>
          </View>
        </Sheet>
      </If>
    </>
  );
}
