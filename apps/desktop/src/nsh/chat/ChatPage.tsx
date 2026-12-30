import { announce, effect, keyboardFrame, safeAreaInsets, Scroll, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Sheet as Drawer } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { Button, Icon, IconButton, icons, SheetFrame } from "../ui";
import { Notifications } from "../ui/Notifications";
import { AccountMenu } from "./Account";
import type { Account, AccountStore } from "./account-store";
import { BinSheet } from "./BinSheet";
import { Composer, type Editing, type MessageField, receive } from "./Composer";
import { ConversationList, UnreadDot } from "./ConversationList";
import { ConversationMenu } from "./ConversationMenu";
import { deleteMessage, RenameSheet } from "./dialogs";
import { ChannelLock } from "./Encryption";
import { attachmentsOf, textOf } from "./engine/tree";
import type { AssistantMessage, Conversation, UserMessage } from "./engine/types";
import { t } from "./i18n";
import { ModelList } from "./ModelPicker";
import { ProtectionSheet } from "./Protection";
import { copyReply } from "./Messages";
import { SearchDialog } from "./SearchDialog";
import { type AppearanceSetting, SettingsSheet } from "./SettingsSheet";
import { bindShortcuts, hasKeyboard, ShortcutsSheet } from "./shortcuts";
import type { ChatStore } from "./store";
import { Transcript } from "./Transcript";

/** From this width the conversations stay beside the chat. */
const WIDE = 768;

export function ChatPage(props: {
  store: ChatStore;
  accounts: AccountStore;
  account: Account;
  appearance: AppearanceSetting;
  /** Says that everything shown is sample data, beside each encryption state. */
  sample?: string;
  /** Prompts a new chat offers. */
  suggestions?: readonly string[];
  /** Shown at the top right. */
  corner?: JSX.Element;
  /** Whether the page is the one shown, where there are others. */
  active?: () => boolean;
}) {
  const { store } = props;
  const wide = () => windowSize().width >= WIDE;
  const insets = safeAreaInsets();
  const drawer = signal(false);
  const editing = signal<UserMessage | undefined>(undefined);
  /** The reply to write again with another model, or with a change the user describes. */
  const choosing = signal<AssistantMessage | undefined>(undefined);
  const wishing = signal<AssistantMessage | undefined>(undefined);
  const renaming = signal<Conversation | undefined>(undefined);
  const searching = signal(false);
  const settings = signal(false);
  const bin = signal(false);
  const shortcuts = signal(false);
  const dropping = signal(false);
  const selected = () => store.selected();
  const written = () => store.messages().length > 0 || Boolean(selected().body);
  const title = () => selected().temporary ? t("page.temporary") : selected().title || t("page.newChat");

  const queued = () => store.unsent.queue().find(({ id }) => id === store.unsent.editing());
  const endEditing = () => { editing.set(undefined); wishing.set(undefined); store.unsent.editing.set(undefined); };
  const change = (): Editing | undefined => {
    const message = editing();
    if (message) return { text: textOf(message), attachments: attachmentsOf(message), note: t("composer.editing"), save: (text) => store.engine.edit(message.id, text, store.model()) };
    const reply = wishing();
    if (reply) return { text: "", attachments: [], note: t("again.note"), save: (wish) => store.engine.retry(reply.id, store.model(), wish) };
    const item = queued();
    return item && { text: item.text, attachments: item.attachments, note: t("queue.editing"), queued: true, save: (text) => store.unsent.changeQueued(item.id, text) };
  };

  let field: MessageField | undefined;
  const focusMessage = () => field?.focus();
  const create = () => { endEditing(); drawer.set(false); store.engine.create(); focusMessage(); };
  bindShortcuts({
    create, focusMessage,
    search: () => { drawer.set(false); searching.set(true); },
    copyReply: () => {
      const reply = store.messages().findLast((message) => message.role === "assistant" && !message.erased);
      if (reply?.role === "assistant" && reply.status !== "streaming") void copyReply(reply);
    },
    shortcuts: () => shortcuts.set(true),
    // Beside other pages, the app's own settings have this key.
    settings: props.active ? undefined : () => settings.set(true),
  }, () => props.active?.() !== false);

  // The end of a reply is silent for who does not see it.
  let before = { id: "", streaming: false };
  effect(() => {
    const now = { id: selected().id, streaming: store.streaming() };
    if (now.id === before.id && now.streaming !== before.streaming) {
      const reply = untracked(() => store.messages().at(-1));
      const status = reply?.role === "assistant" ? reply.status : undefined;
      announce(t(now.streaming ? "announce.writing" : status === "done" ? "announce.done" : status === "stopped" ? "message.stopped" : "announce.ended"));
    }
    before = now;
  });

  const sidebar = (onChosen?: () => void) => <>
    <ConversationList store={store} wide={wide()} onRename={(conversation) => { onChosen?.(); renaming.set(conversation); }}
      onSearch={() => { onChosen?.(); searching.set(true); }} onChosen={() => { endEditing(); onChosen?.(); }} />
    <AccountMenu store={props.accounts} account={props.account} onSettings={() => { onChosen?.(); settings.set(true); }}
      onShortcuts={hasKeyboard() ? () => { onChosen?.(); shortcuts.set(true); } : undefined} />
  </>;

  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <View class="min-h-0 flex-1 flex-row">
        <If when={wide()}>
          <View role="navigation" accessibilityLabel={t("page.conversations")} class="w-64 border-r border-border">{sidebar()}</View>
        </If>
        <View class="min-w-0 flex-1" style={{ paddingBottom: Math.max(keyboardFrame().height, insets().bottom) }}
          onFileDragEnter={() => dropping.set(true)} onFileDragLeave={() => dropping.set(false)}
          onFileDrop={({ files, uris }) => { dropping.set(false); if (!change()) void receive(store, { files: (files ?? []).flatMap(({ file }) => file ?? []), uris }); }}>
          <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-1 border-b border-border pl-2" style={{ paddingRight: titleBar().right + 8 }}>
            <If when={!wide()}>
              <View>
                <IconButton ghost label={store.unread() ? t("page.conversationsUnread") : t("page.conversations")} icon={icons.panelLeft} onPress={() => drawer.set(true)} />
                <If when={store.unread()}><UnreadDot class="absolute right-1 top-1" /></If>
              </View>
            </If>
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5 pl-2">
              <If when={selected().temporary}><Icon source={icons.messageCircleDashed} muted /></If>
              <Text role="header" accessibilityLevel={1} class="min-w-0 shrink truncate text-sm font-semibold text-foreground">{title()}</Text>
              <If when={written() && !selected().temporary && !selected().binnedUntil}>
                <ConversationMenu store={store} conversation={selected()} onRename={renaming.set} />
              </If>
            </View>
            {props.corner}
            <ChannelLock compact={!wide()} store={store} sample={props.sample} />
            <If when={selected().temporary} else={
              <If when={!written()}>
                <IconButton ghost label={t("page.startTemporary")} icon={icons.messageCircleDashed} onPress={() => store.engine.create(true)} />
              </If>
            }>
              <IconButton ghost label={t("page.leaveTemporary")} icon={icons.x} onPress={() => { endEditing(); store.engine.create(); }} />
            </If>
          </View>
          <Each of={[selected().id]}>
            {() => (
              <If when={written()} else={<Welcome store={store} suggestions={props.suggestions ?? []} sample={props.sample} />}>
                <If when={!selected().body} else={<Unread failed={selected().body === "failed"} onRetry={() => void store.engine.readAll([selected().id])} />}>
                <Transcript conversation={selected()} messages={store.messages()} reconnecting={store.reconnecting()} models={store.models()} sample={props.sample} saveFile={store.saveFile} actions={{
                  busy: store.streaming,
                  ready: store.ready,
                  edit: (message) => { endEditing(); editing.set(message); },
                  retry: (reply, wish) => { endEditing(); store.engine.retry(reply.id, store.model(), wish); },
                  chooseModel: choosing.set,
                  branch: selected().temporary ? undefined : (reply) => {
                    endEditing();
                    store.engine.branch(reply.id, t("branch.title", { title: selected().title }));
                    announce(t("branch.done"));
                    focusMessage();
                  },
                  remove: (message) => void deleteMessage(store, message).then((deleted) => { if (deleted) endEditing(); }),
                  quote: (passage) => field?.quote(passage),
                  sayWish: (reply) => { endEditing(); wishing.set(reply); },
                  resume: (reply) => store.engine.resume(reply.id),
                  switchVersion: (message, step) => { endEditing(); store.engine.switchVersion(message.id, step); },
                  openBilling: () => void props.accounts.openBilling(),
                }} />
                </If>
              </If>
            )}
          </Each>
          {/* A draft belongs to its conversation, or to the message being edited. */}
          <Each of={[editing()?.id ?? wishing()?.id ?? queued()?.id ?? selected().id]}>
            {() => <Composer store={store} editing={change()} onEditEnd={endEditing} onField={(shown) => { field = shown; }} />}
          </Each>
          <If when={dropping()}>
            <View class="absolute inset-2 items-center justify-center gap-2 rounded-3xl border-2 border-dashed border-ring bg-background" style={{ pointerEvents: "none" }}>
              <Icon source={icons.paperclip} size={24} />
              <Text class="text-sm font-medium text-foreground">{t("page.drop")}</Text>
            </View>
          </If>
        </View>
      </View>
      <Drawer side="left" open={drawer() && !wide()} onOpenChange={({ open }) => drawer.set(open)} accessibilityLabel={t("page.conversations")}
        backdropClass="bg-neutral-950/40" popupClass="h-full w-72 border-r border-border bg-background pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)]">
        {sidebar(() => drawer.set(false))}
        <Notifications inSheet />
      </Drawer>
      <If when={searching()}><SearchDialog store={store} onClose={() => { endEditing(); searching.set(false); }} /></If>
      <If when={renaming()}>{(conversation) => <RenameSheet store={store} conversation={conversation()} onClose={() => renaming.set(undefined)} />}</If>
      <If when={bin()}><BinSheet store={store} onChosen={endEditing} onClose={() => bin.set(false)} /></If>
      <If when={choosing()}>
        {(reply) => (
          <SheetFrame open title={t("again.modelTitle")} onClose={() => choosing.set(undefined)}>
            <ModelList store={store} current={reply().model} images={store.messages().some((message) => attachmentsOf(message).some(({ type }) => type === "image"))}
              onCancel={() => choosing.set(undefined)} onSelect={(id) => { const { id: replyId } = reply(); choosing.set(undefined); endEditing(); store.engine.retry(replyId, id); }} />
          </SheetFrame>
        )}
      </If>
      <If when={shortcuts()}><ShortcutsSheet settings={!props.active} onClose={() => shortcuts.set(false)} /></If>
      <If when={settings()}>
        <SettingsSheet store={store} accounts={props.accounts} account={props.account} appearance={props.appearance} chatOnly={Boolean(props.active)} onBin={() => { settings.set(false); bin.set(true); }} onClose={() => settings.set(false)} />
      </If>
    </View>
  );
}

/** In place of messages that are not read yet, or cannot be. */
function Unread(props: { failed: boolean; onRetry: () => void }) {
  return (
    <View class="min-h-0 flex-1 items-center justify-center gap-3 px-4">
      <If when={props.failed}>
        <Text role="alert" class="max-w-sm text-center text-sm leading-5 text-muted-foreground">{t("page.unread")}</Text>
        <Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={props.onRetry} />
      </If>
    </View>
  );
}

function Welcome(props: { store: ChatStore; suggestions: readonly string[]; sample?: string }) {
  const explaining = signal(false);
  const temporary = () => Boolean(props.store.selected().temporary);
  return (
    <Scroll class="min-h-0 flex-1" contentClass="min-h-full justify-center">
      <View class="w-full items-center gap-5 px-4 py-6">
        <View class="items-center gap-2">
          <Text role="header" class="text-center text-xl font-semibold text-foreground">{temporary() ? t("page.temporary") : t("page.welcome")}</Text>
          <Text class="max-w-md text-pretty text-center text-sm leading-5 text-muted-foreground">{temporary()
            ? t("page.temporaryAbout")
            : t("page.welcomeAbout")}</Text>
          <Button variant="link" label={t("protect.link")} onPress={() => explaining.set(true)} />
          <If when={explaining()}><ProtectionSheet store={props.store} sample={props.sample} onClose={() => explaining.set(false)} /></If>
        </View>
        <If when={!temporary() && props.suggestions.length}>
          <View class="w-full max-w-xl flex-row flex-wrap justify-center gap-2">
            <Each of={props.suggestions}>
              {(suggestion) => <Button label={suggestion()} disabled={!props.store.ready()}
                onPress={() => props.store.engine.send({ text: suggestion() }, props.store.model())} />}
            </Each>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
