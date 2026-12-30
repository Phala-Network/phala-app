import { Clipboard, Image, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { Button, Icon, IconButton, icons, PressTarget, toneColor, type IconSource } from "../ui";
import { EncryptionLock } from "./Encryption";
import type { AssistantMessage, UserMessage } from "./engine/types";
import { Caret, Markdown } from "./Markdown";

export interface MessageActions {
  busy: () => boolean;
  ready: () => boolean;
  edit: (message: UserMessage) => void;
  retry: (message: AssistantMessage) => void;
}

function Action(props: { label: string; icon: IconSource; disabled?: boolean; onPress: () => void }) {
  return <IconButton ghost size="sm" label={props.label} icon={props.icon} disabled={props.disabled} onPress={props.onPress} />;
}

/** The message last copied, shown by a check for a moment. List cells are reused, so it is kept by id. */
const copied = signal("");
async function copy(id: string, text: string) {
  await Clipboard.writeText(text);
  copied.set(id);
  setTimeout(() => { if (copied() === id) copied.set(""); }, 1600);
}

export function SentMessage(props: { message: UserMessage; actions: MessageActions }) {
  return (
    <View class="items-end gap-1 py-2">
      <If when={props.message.images.length}>
        <View class="max-w-full flex-row flex-wrap justify-end gap-2">
          <Each of={props.message.images} key={(image) => image.id}>
            {(image) => <Image src={image().dataUrl} accessibilityLabel={image().name} style={{ width: 160, height: 120, borderRadius: 16, objectFit: "cover" }} />}
          </Each>
        </View>
      </If>
      <If when={props.message.text}>
        <View class="max-w-[85%] rounded-2xl bg-muted px-4 py-2.5">
          <Text class="select-text text-[15px] leading-6 text-foreground">{props.message.text}</Text>
        </View>
      </If>
      <View class="flex-row">
        <Action label={copied() === props.message.id ? "Copied" : "Copy message"} icon={copied() === props.message.id ? icons.check : icons.copy}
          onPress={() => void copy(props.message.id, props.message.text)} />
        <Action label="Edit message" icon={icons.pencil} disabled={props.actions.busy() || !props.actions.ready()} onPress={() => props.actions.edit(props.message)} />
      </View>
    </View>
  );
}

export function Reply(props: {
  message: AssistantMessage;
  modelName: string;
  sample?: string;
  reasoningOpen: boolean;
  onToggleReasoning: () => void;
  actions: MessageActions;
}) {
  const streaming = () => props.message.status === "streaming";
  const plain = () => TextView.plainText(TextView.parse(props.message.text));
  return (
    <View class="gap-2 py-2">
      <View class="min-h-8 flex-row flex-wrap items-center gap-1">
        <Text class="min-w-0 shrink truncate text-sm font-medium text-muted-foreground">{props.modelName}</Text>
        <If when={props.message.verification}>
          {(verification) => <EncryptionLock scope="reply" verification={verification()} sample={props.sample} />}
        </If>
      </View>
      <If when={props.message.reasoning}>
        <Reasoning message={props.message} open={props.reasoningOpen} onToggle={props.onToggleReasoning} />
      </If>
      <If when={props.message.text} else={<If when={streaming() && !props.message.reasoning}><View class="h-6 justify-center"><Caret /></View></If>}>
        <Markdown text={props.message.text} streaming={streaming()} />
      </If>
      <If when={props.message.truncated}><Note text="The reply reached the model's length limit." /></If>
      <If when={props.message.status === "stopped"}><Note text="You stopped this reply." /></If>
      <If when={props.message.error}>
        {(error) => (
          <View role="alert" class="flex-row items-start gap-2 rounded-(--radius-group) border border-destructive/30 bg-destructive/10 px-3 py-2.5">
            <View class="pt-0.5"><Icon source={error().kind === "verification" ? icons.shieldX : icons.triangleAlert} color={toneColor("danger")} /></View>
            <View class="min-w-0 flex-1 gap-2">
              <Text class="text-sm leading-5 text-foreground">{error().message}</Text>
              <If when={error().kind !== "quota" && error().kind !== "verification"}>
                <View class="flex-row"><Button size="xs" label="Try again" icon={icons.rotateCw} disabled={props.actions.busy() || !props.actions.ready()} onPress={() => props.actions.retry(props.message)} /></View>
              </If>
            </View>
          </View>
        )}
      </If>
      <If when={!streaming() && !props.message.error}>
        <View class="-ml-2 flex-row">
          <If when={props.message.text}>
            <Action label={copied() === props.message.id ? "Copied" : "Copy reply"} icon={copied() === props.message.id ? icons.check : icons.copy}
              onPress={() => void copy(props.message.id, plain())} />
          </If>
          <Action label="Try again" icon={icons.rotateCw} disabled={props.actions.busy() || !props.actions.ready()} onPress={() => props.actions.retry(props.message)} />
        </View>
      </If>
    </View>
  );
}

function Note(props: { text: string }) {
  return <Text class="text-xs text-muted-foreground">{props.text}</Text>;
}

function Reasoning(props: { message: AssistantMessage; open: boolean; onToggle: () => void }) {
  const label = () => {
    const ms = props.message.reasoningMs;
    if (ms !== undefined) return `Thought for ${Math.max(1, Math.round(ms / 1000))} s`;
    return props.message.status === "streaming" ? "Thinking…" : "Thought";
  };
  return (
    <View class="gap-2">
      <PressTarget accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class="min-h-8 flex-row items-center gap-1 self-start rounded-full">
        <Text class="text-sm text-muted-foreground">{label()}</Text>
        <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
      </PressTarget>
      <If when={props.open}>
        <View class="border-l-2 border-border pl-3">
          <Text class="select-text text-sm leading-6 text-muted-foreground">{props.message.reasoning}</Text>
        </View>
      </If>
    </View>
  );
}
