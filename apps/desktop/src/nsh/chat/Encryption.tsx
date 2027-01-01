// The lock of the conversation and of each reply. What it opens is in Protection.tsx.
import { signal, Text } from "nsh";
import type { Tone } from "../../shared/contracts";
import { Icon, icons, LIT_QUIET, PressTarget, toneColor, TONE_TEXT, type IconSource } from "../ui";
import type { AssistantMessage, Verification } from "./engine/types";
import { t } from "./i18n";
import { ProtectionSheet, ReplyProofSheet } from "./Protection";
import type { SaveFile } from "./save-file";
import type { ChatStore } from "./store";

const STATES: Record<Verification["state"], { icon: IconSource; tone: Tone }> = {
  verifying: { icon: icons.shield, tone: "neutral" },
  verified: { icon: icons.lock, tone: "success" },
  failed: { icon: icons.shieldX, tone: "danger" },
  unreachable: { icon: icons.shield, tone: "warning" },
  unproven: { icon: icons.shield, tone: "warning" },
  stopped: { icon: icons.shield, tone: "neutral" },
  imported: { icon: icons.shield, tone: "neutral" },
};

function Lock(props: { verification: Verification; word: string; label: string; compact?: boolean; onPress: () => void }) {
  const state = () => STATES[props.verification.state];
  return (
    <PressTarget accessibilityLabel={props.label} onPress={props.onPress}
      class={`min-h-8 pointer-coarse:min-h-(--touch) pointer-coarse:min-w-(--touch) shrink-0 flex-row items-center justify-center gap-1.5 rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
      <Icon source={state().icon} size={14} color={toneColor(state().tone)} />
      <If when={!props.compact || !["verifying", "verified"].includes(props.verification.state)}>
        <Text class={`text-xs font-medium ${state().tone === "success" ? "text-muted-foreground" : TONE_TEXT[state().tone]}`}>{props.word}</Text>
      </If>
    </PressTarget>
  );
}

/** The state of the channel every message goes through. */
export function ChannelLock(props: { store: ChatStore; sample?: string; /** Only the icon while all is well, where room is short. */ compact?: boolean }) {
  const open = signal(false);
  const channel = () => props.store.channel();
  const word = () => t(`lock.${channel().state}`);
  return <>
    <Lock verification={channel()} word={word()} compact={props.compact} label={t("lock.aboutConversation", { state: word() })} onPress={() => open.set(true)} />
    <If when={open()}><ProtectionSheet store={props.store} sample={props.sample} onClose={() => open.set(false)} /></If>
  </>;
}

/** What is known about one reply. */
export function ReplyLock(props: { message: AssistantMessage; verification: Verification; modelName: string; sample?: string; saveFile?: SaveFile; /** In place of showing it here. */ onPress?: () => void }) {
  const open = signal(false);
  // The service may well be connected, and still nobody could check the reply.
  const word = () => t(props.verification.state === "unreachable" ? "reply.unreachable.title" : `lock.${props.verification.state}`);
  return <>
    <Lock verification={props.verification} word={word()} label={t("lock.aboutReply", { state: word() })} onPress={() => { if (props.onPress) props.onPress(); else open.set(true); }} />
    <If when={open()}>
      <ReplyProofSheet message={props.message} verification={props.verification} modelName={props.modelName} sample={props.sample} saveFile={props.saveFile} onClose={() => open.set(false)} />
    </If>
  </>;
}
