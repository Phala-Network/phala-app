import { notify } from "../ui/Notifications";
import { announce, cleanup, computed, effect, keyboardFrame, platform, safeAreaInsets, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { Button, fetchIcons, Icon, IconButton, icons, isMobileApp, isPhone, SheetFrame, SheetScroll } from "../ui";
import { hasMenu } from "../ui/Layer";
import { noticeAbove, noticeField, Notifications } from "../ui/Notifications";
import { AccountMenu, SignInSheet } from "./Account";
import { announceReply } from "./announce-reply";
import { type Account, type AccountStore, offersBilling, payerOf } from "./account-store";
import { isUsedUp, usedUpText, useBalanceText } from "./account-usage";
import { ChatLayout, createChatNavigation } from "./ChatLayout";
import { balanceBeside } from "./payer-choice";
import { Composer, type Editing, type MessageField, receive } from "./Composer";
import { ConversationList } from "./ConversationList";
import { canShare, ConversationMenu } from "./ConversationMenu";
import { deleteMessage, renameConversation, RenameSheet } from "./dialogs";
import { ChannelLock } from "./Encryption";
import { attachmentsOf, textOf } from "./engine/tree";
import type { AssistantMessage, Attachment, Conversation, GivenFile, Message, Project, UserMessage } from "./engine/types";
import type { Sought } from "./find";
import { AttachmentSheet } from "./AttachmentSheet";
import { t } from "./i18n";
import { ModelList } from "./ModelPicker";
import { copyReply, createEdits } from "./Messages";
import { NewChat } from "./NewChat";
import { ProjectPage } from "./ProjectPage";
import { askAboutLinks, asksAboutLinks } from "./LinkedPage";
import { type FileItem, fileOf, givenItem } from "./preview/file";
import { fileKey, type FileVersion, fileVersions, hasNewer, type Seen } from "./preview/versions";
import { offerAt, PlanCard } from "./Research";
import { plannedFor } from "./engine/research";
import { DocumentsSheet } from "./package/documents-ui";
import { createdFiles } from "./package/folder-create-ui";
import type { WrittenItem } from "./preview/DocumentEditor";
import { editedOf, type PreviewItem } from "./preview/find";
import { isBeside, WithPreview } from "./preview/Preview";
import { MoveSheet, ProjectSheet } from "./Projects";
import { followNotices } from "./reply-notice";
import { createCodeOffer } from "./RecoveryCode";
import { saveGiven } from "./Computer";
import { SearchDialog } from "./SearchDialog";
import { SettingsPage, SettingsPartSheet } from "./SettingsPage";
import { type AppearanceSetting, type ChatPane, type SettingsPart, type SettingsPlace, SettingsSheet } from "./SettingsSheet";
import { ShareSheet } from "./share/ShareSheet";
import { askingAgain, askSignOut, type Leaving, SignOutSheet } from "./sign-out";
import { bindShortcuts, hasKeyboard, ShortcutsSheet } from "./shortcuts";
import type { ChatStore } from "./store";
import { Around } from "./surround";
import { tabPlaces } from "./tab";
import { Transcript } from "./Transcript";
import type { VaultStore } from "./vault-store";
import { tellDeletionStopped } from "./VaultSettings";

/** From this width the conversations stay beside the chat. A phone turned on its side is too low for that. */
const WIDE = 768;
/** An app around the chat has no narrower sidebar, and its window is at least 720 wide. */
const WIDE_IN_APP = 720;

export function ChatPage(props: {
  store: ChatStore;
  accounts: AccountStore;
  account: Account;
  appearance: AppearanceSetting;
  /** The key to the chats, where the service keeps them. */
  vault?: VaultStore;
  /** Says that everything shown is sample data, beside each encryption state. */
  sample?: string;
  /** Shown at the top right. */
  corner?: JSX.Element;
  /** Whether the page is the one shown, where there are others. */
  active?: () => boolean;
  /** Brings it to the front there. */
  show?: () => void;
}) {
  const { store } = props;
  const around = Around();
  const wide = () => !isPhone && windowSize().width >= (around ? WIDE_IN_APP : WIDE);
  const navigation = createChatNavigation(around?.onChat);
  const places = tabPlaces(store);
  const edits = createEdits((isSent, returned) => {
    if (returned && !isSent) store.unsent.endEdit(returned);
    // Another one that came back shows now, unless the one that is being sent is still among them.
    if (!returned) edits.bringBack(store.unsent.returned());
  });
  effect(() => { const back = store.unsent.returned(); untracked(() => edits.bringBack(back)); });
  const insets = safeAreaInsets();
  const editing = signal<UserMessage | undefined>(undefined);
  /** The reply to write again with another model, or with a change the user describes. */
  const choosing = signal<AssistantMessage | undefined>(undefined);
  const wishing = signal<AssistantMessage | undefined>(undefined);
  const renaming = signal<Conversation | undefined>(undefined);
  const moving = signal<Conversation | undefined>(undefined);
  const sharing = signal<Conversation | undefined>(undefined);
  /** The project being changed, or a new one. */
  const project = signal<{ project?: Project } | undefined>(undefined);
  const searching = signal(false);
  const settings = signal(false);
  /** One of the parts of the settings, in their place or from elsewhere. */
  const part = signal<SettingsPart | "memory" | undefined>(undefined);
  const shortcuts = signal(false);
  const dropping = signal(false);
  const selected = () => store.selected();
  const written = () => store.messages().length > 0 || Boolean(selected().body);
  const title = () => store.opening() ? t("list.loading") : selected().temporary ? t("page.temporary") : selected().title || (written() ? undefined : store.project()?.name) || t("page.newChat");

  const queued = () => store.unsent.queue().find(({ id }) => id === store.unsent.editing());
  /** What is written in the field instead of the draft, for the message, reply or queued message with this id. */
  const changed = signal<{ id: string; text: string } | undefined>(undefined);
  const textFor = (id: string, before: string) => {
    const now = changed();
    return { text: now?.id === id ? now.text : before, write: (text: string) => changed.set({ id, text }) };
  };
  const endEditing = () => { changed.set(undefined); editing.set(undefined); wishing.set(undefined); store.unsent.editing.set(undefined); };
  const change = (): Editing | undefined => {
    const message = editing();
    if (message) return { ...textFor(message.id, textOf(message)), attachments: attachmentsOf(message), note: t("composer.editing"), asks: { model: store.model(), research: Boolean(message.research && !message.research.steps) }, save: (text) => void store.unsent.edit(message.id, text, store.model()) };
    const reply = wishing();
    if (reply) return { ...textFor(reply.id, ""), attachments: [], note: t("again.note"), asks: { model: store.model(), research: false }, save: (wish) => store.engine.retry(reply.id, store.model(), wish) };
    const item = queued();
    return item && { ...textFor(item.id, item.text), attachments: item.attachments, note: t("queue.editing"), queued: true, asks: { model: item.model || store.model(), research: Boolean(item.research) && store.researches(item.model || store.model()) }, save: (text) => store.unsent.changeQueued(item.id, text) };
  };

  // Once the start is over, which ends with the models.
  let started = false;
  effect(() => {
    if (started || !store.models().length) return;
    started = true;
    void fetchIcons();
  });

  // What is being changed belongs to the open chat. It stays while another page of the app shows.
  const open = computed(() => selected().id);
  effect(() => { open(); untracked(endEditing); });
  /** What the search through all chats found, until its chat shows it. */
  const sought = signal<Sought | undefined>(undefined);
  effect(() => { const id = open(); untracked(() => { if (sought()?.conversation !== id) sought.set(undefined); }); });

  let field: MessageField | undefined;
  const focusMessage = () => field?.focus();
  /** After something that took the focused button away. On a phone it would bring up the keyboard. */
  const backToMessage = () => { if (platform.desktop) focusMessage(); };
  noticeField.focus = backToMessage;
  cleanup(() => { if (noticeField.focus === backToMessage) { noticeAbove.set(0); noticeField.focus = undefined; } });
  let find: (() => void) | undefined;
  let editLast: ((back: () => void) => void) | undefined;
  /** The research whose card is open once more, and the model it would be for. */
  const cardAgain = signal<{ start: UserMessage; model: string } | undefined>(undefined);
  const offerFor = (planId: string, model: string) => offerAt({ conversation: selected(), planId, models: store.models(), model }, {
    provider: store.features().search?.provider ?? "", ready: !store.streaming() && store.ready(), able: store.researches(model), blocked: store.unsent.folders().length ? t("folder.research") : undefined,
    start: (steps) => { cardAgain.set(undefined); store.engine.startResearch(planId, steps, t("research.startText"), model); backToMessage(); },
  });
  /** Asks for another version. A research costs so much that the user sees its card and the price first. */
  const askOnceMore = (reply: AssistantMessage, model: string, wish?: string) => {
    endEditing();
    const start = selected().messages.find(({ id }) => id === reply.parentId);
    if (!wish && start?.role === "user" && start.research?.steps) return cardAgain.set({ start, model });
    store.engine.retry(reply.id, model, wish);
    backToMessage();
  };
  const retry = (reply: AssistantMessage, wish?: string) => askOnceMore(reply, store.model(), wish);
  const regenerate = () => {
    const messages = store.messages();
    const reply = messages.at(-1);
    // As the button below it, which is not there without its question.
    if (reply?.role !== "assistant" || reply.erased || store.streaming() || !store.ready() || !messages.some(({ id, erased }) => id === reply.parentId && !erased)) return;
    retry(reply);
  };
  const create = () => { endEditing(); store.engine.create(); navigation.openChat(); focusMessage(); };
  // One of the other places was chosen, maybe in the menu.
  effect(() => { if (around?.page()) navigation.menu.set(false); });
  cleanup(store.incoming?.(({ text, files }) => {
    endEditing();
    // A chat in the bin has no message box.
    if (selected().binnedUntil) store.engine.create();
    navigation.openChat();
    if (text) store.unsent.writeDraft((draft) => ({ ...draft, text: draft.text ? `${draft.text}\n\n${text}` : text }));
    void receive(store, { files: [...files], uris: [] });
  }) ?? (() => {}));
  const rename = (conversation: Conversation) => void renameConversation(store, conversation, () => renaming.set(conversation));
  store.askWindow?.take({ store, sample: props.sample, refuses: () => store.expired() || Boolean(usedUp()), open: (chat) => { endEditing(); store.engine.select(chat); navigation.openChat(); } });
  followNotices(store, () => { endEditing(); navigation.openChat(); props.show?.(); });
  bindShortcuts({
    create, focusMessage, find: () => { if (written()) find?.(); },
    search: () => searching.set(true),
    copyReply: () => {
      const reply = store.messages().findLast((message) => message.role === "assistant" && !message.erased);
      if (reply?.role === "assistant" && reply.status !== "streaming") void copyReply(reply);
    },
    shortcuts: () => shortcuts.set(true),
    sidebar: () => { if (wide()) navigation.toggleSidebar(); },
    // Beside other pages, the app's own settings have this key.
    settings: props.active ? undefined : () => settings.set(true),
  }, () => props.active?.() !== false);

  /** A picture or file that is shown as a whole. */
  const attachment = signal<Attachment | undefined>(undefined);
  const opened = signal<PreviewItem | FileItem | undefined>(undefined);
  const { beside } = store;
  /** The sheet with the documents of the open chat. */
  const documents = signal(false);
  const writing = computed((): WrittenItem | undefined => {
    const pen = beside.shown();
    return pen && { kind: "written", pen, behind: beside.behind, discard: beside.discard, asks: store.ready, rewrite: (passage, wish, stop) => store.engine.rewrite(passage, wish, store.model(), stop) };
  });
  // One of them has the place beside the chat.
  effect(() => { if (opened()) untracked(() => beside.close()); });
  effect(() => { if (beside.shown()) untracked(() => opened.set(undefined)); });
  /** A picture or file of a message. */
  const openSent = (attachment: Attachment) => {
    const message = store.messages().find((message) => attachmentsOf(message).some(({ id }) => id === attachment.id));
    if (message) opened.set(fileOf(message.id, attachment));
  };
  /** What is shown beside the chat, as long as its reply is: another page closes it for that time, and so stops one that runs. */
  const preview = () => { const item = opened(); return around?.page() ? undefined : writing() ?? (item && shown(item.messageId) ? item : undefined); };

  const openGiven = (messageId: string, file: GivenFile) => opened.set(givenItem(messageId, file, () => store.engine.givenFile(file.blob!)));
  const versions = computed(() => fileVersions(store.messages()));
  const fileVersion = (message: Message, file: GivenFile) => {
    const all = versions().get(fileKey(message.id, file.blob)) ?? [];
    return { index: all.findIndex(({ id }) => id === file.blob) + 1, count: all.length };
  };
  /** Of the file that is open, if it has several. */
  const openVersions = () => {
    const item = opened(), all = item?.kind === "file" ? versions().get(fileKey(item.messageId, item.id)) : undefined;
    return all && all.length > 1 ? { index: all.findIndex(({ message, id }) => message.id === item!.messageId && id === (item as FileItem).id), count: all.length, go: (index: number) => openVersion(all[index]) } : undefined;
  };
  const openVersion = (version: FileVersion | undefined) => {
    if (!version) return;
    const { message, file } = version;
    if ("type" in file) opened.set(fileOf(message.id, file)); else openGiven(message.id, file);
  };
  // A new version takes the place of the one that is open: beside an answer with the new numbers the old ones would be wrong.
  let seen: Seen | undefined;
  effect(() => {
    const item = opened(), before = seen;
    if (item?.kind !== "file") { seen = undefined; return; }
    const open = fileKey(item.messageId, item.id), all = versions().get(open) ?? [];
    seen = { open, versions: all.length ? all.map(({ message, id }) => fileKey(message.id, id)) : [open], messages: store.messages().map(({ id }) => id) };
    if (hasNewer(before, seen)) untracked(() => openVersion(all.at(-1)));
  });

  const savingCode = signal(false);
  const paying = signal(false);
  // A reply costs something, so what is left has changed.
  effect(() => { if (store.streaming()) cleanup(() => void props.accounts.refresh()); });
  const usedUp = () => {
    const payer = payerOf(props.account);
    if (!props.accounts.severalPayers || !isUsedUp(payer)) return undefined;
    const balance = balanceBeside(payer, props.account.payers);
    if (balance === "ask") return { text: usedUpText(payer), label: t("payer.choose"), use: () => paying.set(true) };
    const add = async () => {
      // It says what to do in the browser, and what went wrong.
      paying.set(true);
      if (await props.accounts.signIn(props.account.provider, { funding: "credits" })) paying.set(false);
    };
    return { text: usedUpText(payer), label: useBalanceText(balance ?? payer), use: () => void (balance ? props.accounts.usePayer(balance.id) : add()) };
  };
  const reading = () => {
    const state = props.vault?.state();
    return state?.state === "open" && state.reading;
  };
  /** Where the settings were left for a list, to come back there. */
  const place: SettingsPlace = { offset: 0 };
  const forgetPlace = () => { place.pane = undefined; place.offset = 0; place.list = undefined; };
  const showSettings = (pane?: ChatPane) => {
    if (around) return around.onSettings(pane);
    if (pane) place.pane = pane;
    settings.set(true);
  };
  const closeSettings = () => { forgetPlace(); settings.set(false); };
  const openPart = (chosen: SettingsPart) => {
    settings.set(false);
    // The others are not part of a longer look around.
    if (chosen === "import" || chosen === "code" || chosen === "payer") forgetPlace(); else place.list = chosen;
    if (chosen === "code") savingCode.set(true); else if (chosen === "payer") paying.set(true); else part.set(chosen);
  };
  /** A chat was chosen in a list. */
  const openChosen = () => { forgetPlace(); endEditing(); navigation.openChat(); };
  const closePart = () => { part.set(undefined); if (place.list) settings.set(true); };
  const leaving = signal<Leaving | undefined>(undefined);
  const askLeaving = async (onSaveCode: () => void) => askSignOut({ accounts: props.accounts, vault: props.vault, unsent: edits.any() || Boolean(changed()?.text.trim()) || store.unsent.any() || store.engine.waits() || await beside.waits(), links: store.links, onSaveCode });
  const signOut = () => void askLeaving(() => savingCode.set(true)).then(leaving.set);
  const askAgain = () => {
    props.show?.();
    void askLeaving(() => savingCode.set(true)).then((question) => leaving.set(question && { ...question, endLinks: question.links.count > 0 }));
  };
  askingAgain.ask = askAgain;
  cleanup(() => { if (askingAgain.ask === askAgain) askingAgain.ask = undefined; });
  /** The settings where they are not in a dialog: a page on phones, and a part of the settings of an app around the chat. */
  const settingsPage = (pane?: ChatPane) => (
    <SettingsPage store={store} accounts={props.accounts} account={props.account} appearance={props.appearance} vault={props.vault} inApp={Boolean(around)} pane={pane} askLeaving={askLeaving} onLater={codeOffer?.later}
      onChosen={() => { settings.set(false); openChosen(); props.show?.(); }} />
  );
  if (around) cleanup(around.opened({ settings: settingsPage, provider: props.account.provider }));
  const settingsPaged = () => settings() && isMobileApp && !wide();
  effect(() => navigation.showSettings(settingsPaged(), place.pane));
  /** The sign-in has expired: everything here stays for the next one. */
  const signingIn = signal(false);
  if (props.vault) tellDeletionStopped(props.vault);
  const codeOffer = props.vault && createCodeOffer(props.vault, store, () => savingCode.set(true));

  /** Whether a reply is in front of the user, and no other page of the app in its place. */
  const shown = (id: string) => !around?.page() && store.messages().some((message) => message.id === id && !message.erased);
  cleanup(store.aloud.stop);
  announceReply(() => selected().id, () => store.messages().at(-1), () => Boolean(selected().temporary));

  /** Said on the page of a new chat, and in the list only where that page or its message box is not in view. */
  const unread = () => store.history().state === "failed" && !written() && !around?.page() && (wide() || !navigation.menu());
  /** Two sheets on top of each other are one too many: the side menu goes first. */
  const instead = <T extends unknown[]>(open: (...chosen: T) => void) => (...chosen: T) => {
    // A sheet of the iPhone that comes while the side menu still slides out is over it, goes with it, and ends the app when it comes again.
    // The menu takes presses until it is gone, so a second one waits, too.
    if (platform.os === "ios" && hasMenu()) afterMenu = () => open(...chosen); else open(...chosen);
    navigation.menu.set(false);
  };
  let afterMenu: (() => void) | undefined;
  effect(() => {
    // Opened again on its way out: nobody waits for that sheet any more.
    if (navigation.menu()) afterMenu = undefined;
    if (hasMenu()) return;
    const open = afterMenu;
    afterMenu = undefined;
    if (open) untracked(open);
  });
  const list = (top?: () => JSX.Element) => <>
    <View class="min-h-0 flex-1">
      <ConversationList store={store} top={top} toldFailed={unread()} wide={wide()} elsewhere={Boolean(around?.page())} places={around && (() => around.places(() => navigation.menu.set(false)))} onRename={rename} onMove={instead(moving.set)} onShare={instead(sharing.set)} onProject={instead((chosen) => project.set({ project: chosen }))}
        onSearch={instead(() => searching.set(true))} onChosen={() => { if (!around?.page()) endEditing(); navigation.openChat(); }} />
      {/* `top` is there in the sheet of a small screen alone. */}
      <If when={top}><Notifications inSheet over /></If>
    </View>
    {around?.foot()}
    <AccountMenu store={props.accounts} account={props.account} onSettings={instead(() => showSettings())} onPlan={instead(() => showSettings("plan"))} onSignOut={instead(signOut)}
      onShortcuts={hasKeyboard() ? instead(() => shortcuts.set(true)) : undefined} />
  </>;

  const heading = () => (
    <View class="min-w-0 flex-1 flex-row items-center gap-1.5 pl-2">
      <If when={selected().temporary}><Icon source={icons.messageCircleDashed} muted /></If>
      <If when={store.project()}>{(current) => <>
        <View role="image" accessibilityLabel={t("project.label", { name: current().name })}><Icon source={icons.folder} muted /></View>
        <If when={wide() && written()}><Text class="max-w-40 shrink-0 truncate text-sm text-muted-foreground">{current().name}</Text><Icon source={icons.chevronRight} size={12} muted /></If>
      </>}</If>
      <Text role="header" accessibilityLevel={1} class="min-w-0 shrink truncate text-sm font-medium text-foreground">{store.opening() ? "" : title()}</Text>
      {optionsLast() ? undefined : options()}
    </View>
  );
  /** On a phone they are at the end of the bar, where its apps have them. */
  const optionsLast = () => (isMobileApp || isPhone) && !wide();
  const options = () => (
    <If when={(written() || beside.entries().length) && !selected().temporary && !selected().binnedUntil}>
      <ConversationMenu store={store} conversation={selected()} onRename={rename} onMove={moving.set} onShare={sharing.set} onFind={() => find?.()} onDocuments={beside.able() ? () => documents.set(true) : undefined} />
    </If>
  );
  const trailing = () => <>
    {props.corner}
    {/* A narrow bar has room for the title instead: there it is in the menu alone. */}
    <If when={wide() && beside.entries().length}><Button variant="ghost" label={t("document.list")} icon={icons.fileText} onPress={() => documents.set(true)} /></If>
    <If when={wide() && canShare(store, selected())}><Button variant="ghost" label={t("share.action")} icon={icons.link} onPress={() => sharing.set(selected())} /></If>
    <ChannelLock compact={!wide()} store={store} sample={props.sample} />
    <If when={!wide() && (written() || store.opening())}><IconButton ghost label={t("page.newChat")} icon={icons.squarePen} onPress={create} /></If>
    {optionsLast() ? options() : undefined}
    <If when={selected().temporary} else={
      <If when={!written() && !store.opening()}>
        <IconButton ghost label={t("page.startTemporary")} icon={icons.messageCircleDashed} onPress={() => store.engine.create({ temporary: true })} />
      </If>
    }>
      <IconButton ghost label={t("page.leaveTemporary")} icon={icons.x} onPress={() => { endEditing(); store.engine.create(); }} />
    </If>
  </>;
  /** A draft belongs to its conversation, or to the message being edited. */
  const composer = () => (
    <Each of={[editing()?.id ?? wishing()?.id ?? queued()?.id ?? selected().id]}>
      {() => <Composer store={store} onSignIn={() => signingIn.set(true)} onOpen={attachment.set} onUnlock={reading() ? props.vault!.retry : undefined} usedUp={usedUp()} unread={unread()} codeOffer={codeOffer?.due() ? codeOffer : undefined} editing={change()} onEditEnd={endEditing} onEditLast={() => { if (written()) editLast?.(focusMessage); }} onRegenerate={regenerate} onField={(shown) => { field = shown; }} />}
    </Each>
  );
  /** On a phone the message box of a new chat is where it stays: the first message does not move it. */
  const atFoot = computed(() => written() || isPhone || windowSize().width < 720);
  // Notices stand over a message box at the foot.
  effect(() => { if (!atFoot()) noticeAbove.set(0); });
  /** Why this is not all of the chat, once that does not pass by itself. */
  const rest = () => { const { body, behind } = selected(); return body || behind === true ? undefined : behind; };
  const chat = () => (
    <View class="min-h-0 flex-1" style={{ paddingBottom: Math.max(keyboardFrame().height, insets().bottom) }}
      onFileDragEnter={() => dropping.set(!selected().binnedUntil && !store.opening())} onFileDragLeave={() => dropping.set(false)}
      onFileDrop={({ files, uris }) => { dropping.set(false); if (!change() && !selected().binnedUntil && !store.opening()) void receive(store, { files: (files ?? []).flatMap(({ file }) => file ?? []), uris }); }}>
      <Each of={[selected().id]}>
        {() => (
          <If when={written() || store.opening()} else={
            <If when={store.project()} else={<NewChat store={store} composer={atFoot() ? undefined : composer} />}>
              {(current) => (
                <ProjectPage store={store} project={current()} composer={atFoot() ? undefined : composer} onEdit={() => project.set({ project: current() })} onOpenFile={attachment.set}
                  onChosen={({ id }) => { endEditing(); store.engine.select(id); navigation.openChat(); }} />
              )}
            </If>
          }>
            <If when={!selected().body && !store.opening()} else={<Unread body={selected().body} onRetry={() => void store.engine.readAll([selected().id])} />}>
            <Transcript conversation={selected()} messages={store.messages()} reconnecting={store.reconnecting()} models={store.models()} sample={props.sample} saveFile={store.saveFile} aloud={store.aloud} shown={shown} places={places} sought={sought()} onSought={() => sought.set(undefined)} wentAlone={store.unsent.wentAlone} edits={edits} onEditLast={(edit) => { editLast = edit; }} onFind={(open) => { find = open; }} onFindEnd={backToMessage} actions={{
              busy: store.streaming,
              openAttachment: openSent,
              ready: store.ready,
              edit: (message) => { endEditing(); editing.set(message); },
              sendEdited: (message, text, again) => {
                endEditing();
                void store.unsent.edit(message.id, text, store.model(), again);
                backToMessage();
              },
              askFirst: (text) => asksAboutLinks(store, text) ? askAboutLinks(store, text).catch(() => false) : undefined,
              unreadable: (message) => store.unreadable(attachmentsOf(message)),
              retry,
              thinking: () => store.thinking()?.levels.filter(({ value }) => value !== (store.thinking()?.chosen ?? store.thinking()?.usual)) ?? [],
              rethink: (reply, level) => { store.chooseThinking(level); askOnceMore(reply, store.model()); },
              chooseModel: choosing.set,
              sayWish: (reply) => { endEditing(); wishing.set(reply); },
              stop: () => { store.engine.stop(); backToMessage(); },
              resume: (reply) => { store.engine.resume(reply.id); backToMessage(); },
              switchVersion: (message, step) => { endEditing(); store.engine.switchVersion(message.id, step); },
              quote: selected().binnedUntil ? undefined : (passage) => field?.quote(passage),
              remembered: (id) => store.settings().memories?.flatMap((kept) => kept.from === id ? kept.text : []) ?? [],
              research: store.features().research && store.features().search && {
                offer: offerFor,
                again: (start) => cardAgain.set({ start, model: store.model() }),
                steer: (reply, said) => store.engine.steer(reply.id, said),
              },
              openMemory: () => part.set("memory"),
              preview: opened.set,
              documentFor: (step, id) => {
                const all = beside.entries();
                return (all.find(({ record }) => record.value.step === step)
                  ?? all.find(({ record }) => record.value.id === id))?.record.value;
              },
              openDocument: beside.able() ? async (id) => {
                const chat = selected().id;
                await beside.refresh();
                if (selected().id !== chat) return;
                const entry = beside.entries().find(({ record }) => record.value.id === id);
                if (entry) beside.open(entry);
                else notify(t("document.goneElsewhere"), "neutral");
              } : undefined,
              partsOf: store.folders?.partsOf,
              created: (message) => createdFiles(store, message),
              write: beside.able() ? (message) => beside.begin(message.id, editedOf(message)) : undefined,
              openGiven: (message, file) => openGiven(message.id, file),
              fileVersion,
              knowsComputer: () => Boolean(store.computer()?.files),
              saveGiven: (file) => saveGiven(store, file),
              branch: selected().temporary ? undefined : (reply) => {
                endEditing();
                store.engine.branch(reply.id, t("branch.title", { title: selected().title }));
                announce(t("branch.done"));
                focusMessage();
              },
              remove: (message) => void deleteMessage(store, message).then((deleted) => { if (deleted) { endEditing(); backToMessage(); } }),
              openBilling: offersBilling(payerOf(props.account)) ? () => void props.accounts.openBilling() : undefined,
              signIn: () => signingIn.set(true),
            }} />
            </If>
          </If>
        )}
      </Each>
      <If when={rest()}>{(why) => <Rest why={why()} onRetry={() => void store.engine.readRest(selected().id)} />}</If>
      <If when={atFoot() && !store.opening()}><View onLayout={({ bounds }) => noticeAbove.set(bounds.size.height)}>{composer()}</View></If>
      <If when={dropping()}>
        <View class="absolute inset-2 items-center justify-center gap-2 rounded-(--radius-composer) border-2 border-dashed border-ring bg-background" style={{ pointerEvents: "none" }}>
          <Icon source={icons.paperclip} size={24} />
          <Text class="text-sm font-medium text-foreground">{t("page.drop")}</Text>
        </View>
      </If>
    </View>
  );

  return (
    <View class="flex-1">
      <WithPreview item={preview()} versions={openVersions()} messages={store.messages()} readers={{ drawPdf: store.drawPdf, readPdf: store.readPdf }} saveFile={store.saveFile} onItem={opened.set} onWrite={beside.able() ? (item) => beside.begin(item.messageId, item.source) : undefined}
        // Where it covers the chat, the next question can only be written once it is closed.
        onClose={() => { opened.set(undefined); beside.close(!isBeside()); backToMessage(); }}>
        <ChatLayout wide={wide()} navigation={navigation} page={around?.page()} title={title()} unread={store.unread()} attention={around?.attention()} trouble={store.history().unsaved ? t("list.unsaved") : undefined} onCreate={create} onSkip={focusMessage} list={list} settings={settingsPage} onPane={(pane) => { place.pane = pane; }} onSettingsClose={closeSettings} chat={chat} heading={heading} trailing={trailing} />
      </WithPreview>
      <If when={signingIn()}>
        <SignInSheet account={props.accounts} title={t("account.again")} description={t("account.againAbout")} onClose={() => { signingIn.set(false); void store.connect(); }} />
      </If>
      <SettingsPartSheet part={paying() ? "payer" : undefined} store={store} accounts={props.accounts} account={props.account} onChosen={openChosen} onClose={() => paying.set(false)} />
      <If when={searching()}><SearchDialog store={store} onChosen={navigation.openChat} onFound={sought.set} onClose={() => { endEditing(); searching.set(false); }} /></If>
      <If when={documents() && beside.able()}><DocumentsSheet store={store} onClose={() => documents.set(false)} /></If>
      <If when={renaming()}>{(conversation) => <RenameSheet store={store} conversation={conversation()} onClose={() => renaming.set(undefined)} />}</If>
      <If when={moving()}>{(conversation) => <MoveSheet store={store} conversation={conversation()} onClose={() => moving.set(undefined)} />}</If>
      <If when={sharing()}>{(conversation) => <ShareSheet store={store} conversation={conversation()} onLinks={() => { sharing.set(undefined); part.set("links"); }} onClose={() => sharing.set(undefined)} />}</If>
      <If when={project()}>
        {(shown) => (
          <ProjectSheet store={store} project={shown().project} onClose={() => project.set(undefined)}
            onSaved={({ id }) => { if (!shown().project) { endEditing(); store.engine.create({ project: id }); navigation.openChat(); } }} />
        )}
      </If>
      <SettingsPartSheet part={part()} store={store} accounts={props.accounts} account={props.account} vault={props.vault} onChosen={openChosen} onSaveCode={() => { part.set(undefined); savingCode.set(true); }} onClose={closePart} />
      <If when={choosing()}>
        {(reply) => (
          <SheetFrame open title={t("again.modelTitle")} onClose={() => choosing.set(undefined)}>
            <ModelList store={store} current={reply().model} only={plannedFor(selected(), reply()) ? store.researches : undefined} images={store.messages().some((message) => attachmentsOf(message).some(({ type }) => type === "image"))}
              onCancel={() => choosing.set(undefined)} onSelect={(id) => { const again = reply(); choosing.set(undefined); askOnceMore(again, id); }} />
          </SheetFrame>
        )}
      </If>
      <If when={cardAgain()}>
        {(again) => (
          <SheetFrame open title={t("research.plan")} onClose={() => cardAgain.set(undefined)}>
            <SheetScroll>
              <PlanCard bare id={again().start.id} steps={again().start.research?.steps ?? []} offer={offerFor(again().start.parentId ?? "", again().model)} />
            </SheetScroll>
          </SheetFrame>
        )}
      </If>
      <If when={attachment()}>{(shown) => <AttachmentSheet attachment={shown()} onClose={() => attachment.set(undefined)} />}</If>
      <If when={shortcuts()}><ShortcutsSheet onClose={() => shortcuts.set(false)} /></If>
      <SettingsPartSheet part={savingCode() ? "code" : undefined} store={store} accounts={props.accounts} account={props.account} vault={props.vault} onChosen={openChosen} onLater={codeOffer?.later} onClose={() => savingCode.set(false)} />
      <If when={settings() && !settingsPaged()}>
        <SettingsSheet store={store} accounts={props.accounts} account={props.account} appearance={props.appearance} vault={props.vault} onSignOut={signOut} onOpen={openPart} place={place} onClose={closeSettings} />
      </If>
      <If when={leaving()}>{(question) => <SignOutSheet leaving={question()} onClose={() => leaving.set(undefined)} />}</If>
    </View>
  );
}

/** Under messages that are not all there are. */
function Rest(props: { why: "stopped" | "damaged" | "newer"; onRetry: () => void }) {
  const text = () => t(props.why === "stopped" ? "page.restStopped" : props.why === "newer" ? "page.restNewer" : "page.restDamaged");
  return (
    <View role="status" class="mx-auto w-full max-w-(--width-column) flex-row flex-wrap items-center gap-3 px-4 py-2">
      <Text class="min-w-0 flex-1 text-sm text-muted-foreground">{text()}</Text>
      <Button size="sm" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={props.onRetry} />
    </View>
  );
}

/** In place of messages that are not read yet, or cannot be. */
function Unread(props: { body: Conversation["body"]; onRetry: () => void }) {
  return (
    <View class="min-h-0 flex-1 items-center justify-center gap-3 px-4">
      <If when={props.body !== "absent" && props.body}>
        <Text role="alert" class="max-w-sm text-center text-sm text-muted-foreground">{t(props.body === "newer" ? "page.newer" : "page.unread")}</Text>
        <Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={props.onRetry} />
      </If>
    </View>
  );
}
