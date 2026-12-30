import { announce, Clipboard, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { Button, Icon, IconButton, icons, Menu, MenuItem, MenuSeparator, PressTarget, toneColor, type IconSource } from "../ui";
import { AttachmentChip } from "./AttachmentChip";
import { ReplyLock } from "./Encryption";
import { attachmentsOf, textOf } from "./engine/tree";
import type { AssistantMessage, Message, MessagePart, ReasoningPart, UserMessage } from "./engine/types";
import { passagesOf } from "./engine/quote";
import { WISHES } from "./engine/wire";
import { errorText, t } from "./i18n";
import { Caret, type CodeFolds, Markdown } from "./Markdown";
import type { SaveFile } from "./save-file";

export interface MessageActions {
  busy: () => boolean;
  ready: () => boolean;
  edit: (message: UserMessage) => void;
  /** Asks for another version, with what should be different if anything. */
  retry: (message: AssistantMessage, wish?: string) => void;
  chooseModel: (message: AssistantMessage) => void;
  sayWish: (message: AssistantMessage) => void;
  resume: (message: AssistantMessage) => void;
  switchVersion: (message: Message, step: number) => void;
  /** Starts a new chat with everything up to a reply. A temporary chat has no such copy. */
  branch?: (message: AssistantMessage) => void;
  remove: (message: Message) => void;
  quote: (passage: string) => void;
  openBilling: () => void;
}

/** Which version of a message is shown, counted from 1. */
export interface Version {
  index: number;
  count: number;
}

function Action(props: { label: string; icon: IconSource; disabled?: boolean; onPress: () => void }) {
  return <IconButton ghost size="sm" label={props.label} icon={props.icon} disabled={props.disabled} onPress={props.onPress} />;
}

function MenuButton(props: { label: string; icon: IconSource }) {
  return (
    <View role="button" focusable accessibilityLabel={props.label}
      class="size-8 pointer-coarse:size-11 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted">
      <Icon source={props.icon} />
    </View>
  );
}

/** The message last copied, shown by a check for a moment. List cells are reused, so it is kept by id. */
const copied = signal("");
async function copy(id: string, text: string) {
  await Clipboard.writeText(text);
  announce(t("common.copied"));
  copied.set(id);
  setTimeout(() => { if (copied() === id) copied.set(""); }, 1600);
}

/** A reply without its Markdown marks. */
const plainText = (message: AssistantMessage) => TextView.plainText(TextView.parse(textOf(message)));
export const copyReply = (message: AssistantMessage) => copy(message.id, plainText(message));

function Versions(props: { message: Message; version: Version; actions: MessageActions }) {
  return (
    <If when={props.version.count > 1}>
      <View class="flex-row items-center" accessibilityLabel={t("message.version", { ...props.version })}>
        <Action label={t("message.earlier")} icon={icons.chevronLeft} disabled={props.version.index === 1 || props.actions.busy()} onPress={() => props.actions.switchVersion(props.message, -1)} />
        <Text class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${props.version.index}/${props.version.count}`}</Text>
        <Action label={t("message.later")} icon={icons.chevronRight} disabled={props.version.index === props.version.count || props.actions.busy()} onPress={() => props.actions.switchVersion(props.message, 1)} />
      </View>
    </If>
  );
}

/** Actions that are rarely needed. */
function More(props: { message: Message; actions: MessageActions }) {
  return (
    <If when={!props.actions.busy()} else={<Action label={t("message.more")} icon={icons.ellipsis} disabled onPress={() => {}} />}>
      <Menu trigger={<MenuButton label={t("message.more")} icon={icons.ellipsis} />}>
        <If when={props.message.role === "assistant" && textOf(props.message) && props.actions.branch}>
          <MenuItem label={t("message.branch")} icon={icons.split} onSelect={() => props.actions.branch?.(props.message as AssistantMessage)} />
          <MenuSeparator />
        </If>
        <MenuItem label={t("message.delete")} icon={icons.trash} destructive onSelect={() => props.actions.remove(props.message)} />
      </Menu>
    </If>
  );
}

/** Where a deleted message was, while others still follow it. */
export function DeletedMessage(props: { message: Message; version: Version; actions: MessageActions }) {
  return (
    <View class="min-h-8 flex-row flex-wrap items-center gap-2 py-2" classList={{ "justify-end": props.message.role === "user" }}>
      <Note text={t("message.deleted")} />
      <Versions message={props.message} version={props.version} actions={props.actions} />
    </View>
  );
}

export function SentMessage(props: { message: UserMessage; version: Version; actions: MessageActions }) {
  const text = () => textOf(props.message);
  return (
    <View class="items-end gap-1 py-2">
      <If when={attachmentsOf(props.message).length}>
        <View class="max-w-full flex-row flex-wrap items-end justify-end gap-2">
          <Each of={attachmentsOf(props.message)} key={({ id }) => id}>{(item) => <AttachmentChip attachment={item()} />}</Each>
        </View>
      </If>
      <If when={text()}>
        <View class="max-w-[85%] gap-2 rounded-2xl bg-muted px-4 py-2.5">
          <Each of={passagesOf(text())}>
            {(passage, index) => (
              <View classList={{ "border-l-2 border-input pl-3": passage().quote }}>
                <Text accessibilityLabel={passage().quote ? t("message.quoted", { text: passage().text }) : index() ? undefined : t("message.sent", { text: passage().text })}
                  class="select-text" classList={{ "text-sm leading-5 text-muted-foreground": passage().quote, "text-[15px] leading-6 text-foreground": !passage().quote }}>{passage().text}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View class="-mr-2 flex-row items-center">
        <Versions message={props.message} version={props.version} actions={props.actions} />
        <If when={text()}>
          <Action label={copied() === props.message.id ? t("common.copied") : t("message.copy")} icon={copied() === props.message.id ? icons.check : icons.copy}
            onPress={() => void copy(props.message.id, text())} />
        </If>
        <Action label={t("message.edit")} icon={icons.pencil} disabled={props.actions.busy() || !props.actions.ready()} onPress={() => props.actions.edit(props.message)} />
        <More message={props.message} actions={props.actions} />
      </View>
    </View>
  );
}

export function Reply(props: {
  message: AssistantMessage;
  version: Version;
  /** The message it answers is still there, so it can be asked for again. */
  asked: boolean;
  /** Nothing follows it, so it can go on. */
  last: boolean;
  /** Its stream is lost for now. */
  reconnecting: boolean;
  modelName: string;
  temporary: boolean;
  saveFile?: SaveFile;
  sample?: string;
  /** Whether the reasoning at this place among the parts is open. */
  reasoningOpen: (index: number) => boolean;
  onToggleReasoning: (index: number) => void;
  folds?: CodeFolds;
  actions: MessageActions;
}) {
  const streaming = () => props.message.status === "streaming";
  const stopping = () => props.message.run.state === "cancelling";
  const text = () => textOf(props.message);
  const parts = () => props.message.parts;
  /** The part being written now. */
  const active = (index: number) => streaming() && !stopping() && index === parts().length - 1;
  /** Why the reply ends early, when it can go on from there. */
  const early = () => props.message.truncated ? t("message.truncated")
    : props.message.status === "interrupted" ? props.temporary
      ? t("message.temporaryLost")
      : t("message.interrupted") : undefined;
  return (
    <View class="gap-2 py-2">
      <View class="min-h-8 flex-row flex-wrap items-center gap-1">
        <Text role="header" accessibilityLevel={3} accessibilityLabel={t("message.from", { model: props.modelName })} class="min-w-0 shrink truncate text-sm font-medium text-muted-foreground">{props.modelName}</Text>
        <If when={props.message.verification}>
          {(verification) => <ReplyLock message={props.message} verification={verification()} modelName={props.modelName} sample={props.sample} saveFile={props.saveFile} />}
        </If>
      </View>
      <Each of={parts().map((_, index) => index)}>
        {(index) => <Part part={parts()[index()]} active={active(index())} open={props.reasoningOpen(index())} onToggle={() => props.onToggleReasoning(index())} folds={props.folds} />}
      </Each>
      <If when={streaming() && !stopping() && !parts().length}><View class="h-6 justify-center"><Caret /></View></If>
      <If when={streaming() && props.reconnecting}><Note text={t("message.reconnecting")} /></If>
      <If when={stopping()}><Note text={t("message.stopping")} /></If>
      <If when={early()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Note text={early()!} />
          <If when={props.last && (text() || props.asked)}>
            <Button size="xs" label={text() ? t("message.continue") : t("common.tryAgain")} disabled={props.actions.busy() || !props.actions.ready()}
              onPress={() => (text() ? props.actions.resume : props.actions.retry)(props.message)} />
          </If>
        </View>
      </If>
      <If when={props.message.finishReason === "content_filter"}><Note text={t("message.filtered")} /></If>
      <If when={props.message.status === "stopped"}><Note text={t("message.stopped")} /></If>
      <If when={props.message.error}>
        {(error) => (
          <View role="alert" class="flex-row items-start gap-2 rounded-(--radius-group) border border-destructive/30 bg-destructive/10 px-3 py-2.5">
            <View class="pt-0.5"><Icon source={error().kind === "verification" ? icons.shieldX : icons.triangleAlert} color={toneColor("danger")} /></View>
            <View class="min-w-0 flex-1 gap-2">
              <Text class="text-sm leading-5 text-foreground">{errorText(error().kind)}</Text>
              <If when={error().kind !== "verification"}>
                <View class="flex-row gap-2">
                  <If when={error().kind === "quota"}><Button size="xs" label={t("common.billing")} icon={icons.creditCard} onPress={props.actions.openBilling} /></If>
                  <If when={props.asked}><Button size="xs" label={t("common.tryAgain")} icon={icons.rotateCw} disabled={props.actions.busy() || !props.actions.ready()} onPress={() => props.actions.retry(props.message)} /></If>
                </View>
              </If>
            </View>
          </View>
        )}
      </If>
      <If when={!streaming()}>
        <View class="-ml-2 flex-row items-center">
          <Versions message={props.message} version={props.version} actions={props.actions} />
          <If when={text()}>
            <Action label={copied() === props.message.id ? t("common.copied") : t("message.copyReply")} icon={copied() === props.message.id ? icons.check : icons.copy}
              onPress={() => void copyReply(props.message)} />
          </If>
          <If when={!props.message.error && props.asked}>
            <Again message={props.message} actions={props.actions} />
          </If>
          <More message={props.message} actions={props.actions} />
        </View>
      </If>
    </View>
  );
}

/** Asks for another version of a reply. The earlier ones stay. */
function Again(props: { message: AssistantMessage; actions: MessageActions }) {
  const { actions } = props;
  const disabled = () => actions.busy() || !actions.ready();
  return (
    <If when={!disabled()} else={<Action label={t("message.regenerate")} icon={icons.refreshCw} disabled onPress={() => {}} />}>
      <Menu trigger={<MenuButton label={t("message.regenerate")} icon={icons.refreshCw} />}>
        <MenuItem label={t("common.tryAgain")} icon={icons.refreshCw} onSelect={() => actions.retry(props.message)} />
        <If when={textOf(props.message)}>
          <MenuItem label={t("again.shorter")} icon={icons.listMinus} onSelect={() => actions.retry(props.message, WISHES.shorter)} />
          <MenuItem label={t("again.longer")} icon={icons.listPlus} onSelect={() => actions.retry(props.message, WISHES.longer)} />
        </If>
        <MenuSeparator />
        <MenuItem label={t("again.model")} icon={icons.bot} onSelect={() => actions.chooseModel(props.message)} />
        <If when={textOf(props.message)}>
          <MenuItem label={t("again.say")} icon={icons.pencil} onSelect={() => actions.sayWish(props.message)} />
        </If>
      </Menu>
    </If>
  );
}

/** One piece of a reply, at its place. Kinds without a look of their own are left out. */
function Part(props: { part?: MessagePart; active: boolean; open: boolean; onToggle: () => void; folds?: CodeFolds }) {
  const reasoning = () => props.part?.type === "reasoning" ? props.part : undefined;
  const text = () => props.part?.type === "text" ? props.part.text : undefined;
  return (
    <If when={reasoning()} else={<If when={text()}>{(value) => <Markdown text={value()} streaming={props.active} folds={props.folds} />}</If>}>
      {(part) => <Reasoning part={part()} active={props.active} open={props.open} onToggle={props.onToggle} />}
    </If>
  );
}

function Note(props: { text: string }) {
  return <Text class="text-xs text-muted-foreground">{props.text}</Text>;
}

function Reasoning(props: { part: ReasoningPart; active: boolean; open: boolean; onToggle: () => void }) {
  const label = () => {
    const { ms } = props.part;
    return props.active ? t("message.thinking") : t("message.thought", { seconds: Math.max(1, Math.round(ms / 1000)) });
  };
  return (
    <View class="gap-2">
      <PressTarget accessibilityLabel={label()} accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class="min-h-8 pointer-coarse:min-h-11 flex-row items-center gap-1 self-start rounded-full">
        <Text class="text-sm text-muted-foreground">{label()}</Text>
        <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
      </PressTarget>
      <If when={props.open}>
        <View class="border-l-2 border-border pl-3">
          <Text class="select-text text-sm leading-6 text-muted-foreground">{props.part.text}</Text>
        </View>
      </If>
    </View>
  );
}
