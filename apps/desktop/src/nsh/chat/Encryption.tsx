// The lock of a conversation or a reply, and the sheet that explains it.
import { signal, Text, View } from "nsh";
import type { Tone } from "../../shared/contracts";
import { Icon, icons, Muted, PressTarget, Sheet, toneColor, TONE_TEXT, type IconSource } from "../ui";
import type { Verification } from "./engine/types";

const STATES: Record<Verification["state"], { label: string; title: string; text: string; icon: IconSource; tone: Tone }> = {
  verifying: {
    label: "Verifying",
    title: "Verifying the secure hardware",
    text: "This device is checking the secure hardware. Nothing is sent until the check passes.",
    icon: icons.shield,
    tone: "neutral",
  },
  verified: {
    label: "Encrypted",
    title: "End-to-end encrypted",
    text: "Encrypted on this device. Opened only inside secure hardware this device has checked.",
    icon: icons.lock,
    tone: "success",
  },
  failed: {
    label: "Not verified",
    title: "Verification failed",
    text: "This device could not verify the secure hardware. Sending is blocked, and messages are never sent without encryption.",
    icon: icons.shieldX,
    tone: "danger",
  },
  unreachable: {
    label: "Not connected",
    title: "The service could not be reached",
    text: "This device could not check the secure hardware, because the service did not answer. Nothing is sent until the check passes.",
    icon: icons.shield,
    tone: "warning",
  },
};

const REPLY_FAILED = "This device could not verify the secure hardware for this reply. Do not rely on it being private.";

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
  const text = () => props.scope === "reply" && props.verification.state === "failed" ? REPLY_FAILED : state().text;
  return (
    <>
      <PressTarget
        accessibilityLabel={`${state().label}. About this ${props.scope}'s encryption`}
        onPress={() => open.set(true)}
        class="min-h-8 pointer-coarse:min-h-11 shrink-0 flex-row items-center gap-1.5 rounded-full px-2 hover:bg-muted active:bg-muted"
      >
        <Icon source={state().icon} size={14} color={toneColor(state().tone)} />
        <If when={!props.compact || props.verification.state !== "verified"}>
          <Text class={`text-xs font-medium ${TONE_TEXT[state().tone]}`}>{state().label}</Text>
        </If>
      </PressTarget>
      <If when={open()}>
        <Sheet open title={state().title} onClose={() => open.set(false)}>
          <View class="gap-3">
            <View class="flex-row gap-3">
              <View class="pt-0.5"><Icon source={state().icon} size={20} color={toneColor(state().tone)} /></View>
              <Text class="min-w-0 flex-1 text-sm leading-6 text-foreground">{text()}</Text>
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
