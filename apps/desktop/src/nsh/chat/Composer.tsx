import { announce, cleanup, createMotion, effect, keyboardFrame, keymap, lifecycle, platform, Scroll, signal, Storage, Text, untracked, View, type ViewRef, windowSize, type InputRef } from "nsh";
import { Haptics } from "nsh/mobile";
import type { Tone } from "../../shared/contracts";
import { ActionMenu, Button, Hint, Icon, IconButton, icons, isCovered, isLow, isPhone, isTiny, LIT_QUIET, PressTarget, ReleaseButton, sizeOf, SWAP, TONE_TEXT, toneColor, type IconSource, WRITING } from "../ui";
import { AttachmentChip, ReadingChip } from "./AttachmentChip";
import { MAX_ATTACHMENTS, pickFiles, pickImages, readSource, roomFor, type Source, sourceOf, sourceOfUri, takeOne } from "./attachments";
import { type Dictated, type DictationField, withSpoken } from "./dictation";
import { DictateButton, DictationBar } from "./DictationBar";
import { withQuote } from "./engine/quote";
import type { Attachment, Conversation } from "./engine/types";
import { t } from "./i18n";
import { askAboutLinks, asksAboutLinks } from "./LinkedPage";
import { BESIDE, MessageInput, WRITTEN } from "./MessageInput";
import { ModelName, ModelPicker } from "./ModelPicker";
import { notify } from "../ui/Notifications";
import { binDate, restore } from "./dialogs";
import { textSizeOf } from "./Projects";
import { folderReason } from "./package/folder-ui";
import { Queue } from "./Queue";
import { FolderQuestion } from "./package/folder-create-ui";
import { FormerTexts, rewindReason } from "./package/folder-edit-ui";
import type { Asks, ChatStore } from "./store";
import { Trouble } from "./Trouble";
import { WorkLine } from "./WorkLine";
import { EDIT_LAST_KEYS, REGENERATE_KEYS } from "./shortcuts";
import type { ComposerDraft, Reading } from "./unsent";

/** Characters from which a pasted text becomes a file: about a page and a half. The chat stays readable, and the question stands on its own. */
const LONG_PASTE = 4000;
const UNKEPT = "chat.draftsUnkept";
/** The height that the field needs beside files and notes: header, one row of files, field, buttons. */
const ROOMY = 280;
/** Between two things in a row of the box. */
const GAP = 4;
/** What the add button takes of the row that it shares with the text. */
const ADD = sizeOf(platform.desktop ? "height-composer" : "touch") + GAP;
/** More than this is never one line, and need not be measured. */
const LINE_LENGTH = 300;

/** Files on their way into the composer: dropped on the page, or pasted. */
interface Incoming {
  files: readonly File[];
  uris: readonly string[];
}

/** Why the last files were refused, until the next change. */
const problems = signal<readonly string[]>([]);

/** One file at a time, so that each knows the room that is left and only one is unpacked in memory. */
let queue = Promise.resolve();

/** Not on the iPhone: there the fade puts the files into a holder without a size, and VoiceOver no longer finds them. */
const FADE = platform.os === "ios" ? undefined : 24;

const projectSize = (store: ChatStore, chat = store.selected()) => textSizeOf(store.projects().find(({ id }) => id === chat.project) ?? { files: [] });

/** The files were cut for the model chosen when they were added. Another may read less. */
const tooLong = (store: ChatStore, attachments: readonly Attachment[], chat: Conversation) => {
  const project = projectSize(store, chat);
  return Boolean(attachments.length || project) && roomFor(attachments, store.modelIn(chat), project) < 0;
};

/** The cards just added to the draft that is open, until each came into view: the row before one may be full. A draft that is opened stays at its start. */
const added = new Set<string>();

const showAdded = (id: string, view: ViewRef) => {
  // A file's mark may be gone before it was ever laid out.
  if (added.delete(id)) void view.measure().then((place) => { if (place) view.reveal({ vertical: "nearest", animated: false }); });
};

const countOf = ({ attachments, reading }: ComposerDraft) => attachments.length + reading.length;

/** Whether the user is back in the app since a picker opened, where the app loses the focus to it. */
const back = signal(false);

/** Adds the files that `choose` gives to the draft of the chat that is open now. `name` stands for them until they are there. */
async function addAttachments(store: ChatStore, name: string, choose: (limit: number) => Promise<Source[]>) {
  problems.set([]);
  const { id: chat } = store.selected();
  /** As it is by now. One that was never written in is gone once the user left it, and its draft belongs to the new chat. */
  const conversation = () => store.engine.state().conversations.find(({ id }) => id === chat) ?? store.selected();
  /** Ends the mark, and with it the waiting: the message was to have this file too. */
  const end = (id: string) => {
    const isOpen = store.unsent.draft().reading.some((item) => item.id === id);
    const isThere = store.unsent.writeReading(id, (draft) => ({ ...draft, goesTo: undefined, reading: draft.reading.filter((item) => item.id !== id) }));
    return (problem: string) => { if (isOpen) problems.update((all) => [...all, problem]); else if (isThere) notify(problem, "neutral"); };
  };
  /** With its own mark, which goes. */
  const room = () => Math.min(MAX_ATTACHMENTS, MAX_ATTACHMENTS + 1 - countOf(store.unsent.draft(chat)));
  // Marked before anything is awaited: a picker answers only once it has made the pictures smaller, and until then a message would go without them.
  const mark = crypto.randomUUID();
  back.set(false);
  added.add(mark);
  store.unsent.writeDraft((draft) => ({ ...draft, reading: [...draft.reading, { id: mark, name, picking: true, cancel: () => end(mark) }] }));
  let sources: Source[];
  try {
    sources = await choose(room());
  } catch (error) {
    end(mark)(t((error as { code?: string }).code === "EACCES" ? "attach.noCamera" : "attach.unread"));
    return;
  }
  const waited = store.unsent.waitsFor(mark);
  if (!sources.length) {
    // The user gave up, or a picker left out what it could not read, which it does not tell.
    const tell = end(mark);
    if (waited) tell(t("composer.unsent"));
    return;
  }
  const isOpen = store.unsent.draft().reading.some((item) => item.id === mark);
  // Others may have come meanwhile.
  const limit = Math.max(0, room());
  const taken = sources.slice(0, limit).map((source) => ({ source, id: crypto.randomUUID(), abort: new AbortController() }));
  for (const { id } of taken) added.add(id);
  const isThere = store.unsent.writeReading(mark, (draft) => ({
    ...draft, goesTo: sources.length > limit ? undefined : draft.goesTo,
    reading: draft.reading.flatMap((item): readonly Reading[] | Reading => item.id === mark ? taken.map(({ source, id, abort }) => ({ id, name: source.name, cancel: () => { abort.abort(); end(id); } })) : item),
  }));
  if (!isThere) return;
  if (sources.length > limit) {
    const problem = t("attach.tooMany", { count: MAX_ATTACHMENTS });
    if (isOpen) problems.update((all) => [...all, problem]);
    else notify(problem, "neutral");
  }
  for (const { source, id, abort } of taken) {
    queue = queue.then(async () => {
      if (abort.signal.aborted) return;
      const result = await readSource(source, {
        signal: abort.signal, original: store.features().workspace?.maxFileBytes, room: roomFor(store.unsent.draft(chat).attachments, store.modelIn(conversation()), projectSize(store, conversation())), readPdf: store.readPdf, shrinkPicture: store.shrinkPicture,
        onPage: (read, of) => store.unsent.writeReading(id, (draft) => ({ ...draft, reading: draft.reading.map((item) => item.id === id ? { ...item, pages: { read, of } } : item) })),
      });
      if (typeof result === "string") return end(id)(result);
      if (store.unsent.draft().reading.some((item) => item.id === id)) {
        added.add(result.id);
        announce(t("attach.added", { name: result.name }));
      }
      // It takes the place of its own mark.
      store.unsent.writeReading(id, (draft) => ({ ...draft, reading: draft.reading.filter((item) => item.id !== id), attachments: [...draft.attachments, result] }));
    }).catch(() => {});
  }
}

export const receive = (store: ChatStore, { files, uris }: Incoming) => addAttachments(store, t("attach.files"), async () =>
  [...files.map(sourceOf), ...await Promise.all(uris.map(sourceOfUri))]);

export const addPhoto = (store: ChatStore) => addAttachments(store, t("attach.photo"), () => takeOne(store.takePhoto!));

/** What the field changes instead of the draft. */
export interface Editing {
  text: string;
  /** Keeps what is written, which the field may be taken away from and given back to. */
  write: (text: string) => void;
  /** They stay as they are. */
  attachments: readonly Attachment[];
  /** Says what is being changed. */
  note: string;
  /** What it will ask, which the line under the box speaks of. */
  asks: Asks;
  /** It only waits here: saving sends nothing, and it keeps its model. */
  queued?: boolean;
  save: (text: string) => void;
}

/** The message field, for the page around it. */
export interface MessageField {
  focus: () => void;
  /** Adds a passage to what is written, and puts the caret after it. */
  quote: (passage: string) => void;
}

/** Writes a new message, or changes `editing`. */
export function Composer(props: { store: ChatStore; /** The sign-in has expired. */ onSignIn: () => void; /** Shows a picture or file as a whole. */ onOpen: (attachment: Attachment) => void; /** Only the device's copy is open. */ onUnlock?: () => void; /** The plan is, and the balance pays only if the user says so. */ usedUp?: UsedUp; /** Says that the saved chats could not be read. */ unread?: boolean; codeOffer?: CodeOffer; editing?: Editing; onEditEnd: () => void; /** From the keyboard, unless something is being edited here. */ onEditLast: () => void; onRegenerate: () => void; /** Hands out what the page does with the field. */ onField?: (field: MessageField) => void }) {
  const { store } = props;
  cleanup(() => problems.set([]));
  let input: InputRef | undefined;
  let chooseModel: (() => void) | undefined;

  const text = () => props.editing ? props.editing.text : store.unsent.draft().text;
  const setText = (value: string) => {
    if (props.editing) props.editing.write(value);
    else store.unsent.writeDraft((draft) => ({ ...draft, text: value }));
  };
  props.onField?.({
    focus: () => input?.focus(),
    quote(passage) {
      const value = withQuote(text(), passage);
      setText(value);
      // The field has the new text by then.
      requestAnimationFrame(() => { input?.focus(); input?.setSelection(value.length); });
    },
  });
  const attachments = () => props.editing?.attachments ?? store.unsent.draft().attachments;
  /** After something that took the focused button away. On a phone it would bring up the keyboard. */
  const refocus = () => { if (platform.desktop) input?.focus(); };
  /** After a menu or a question, which gives the focus back to its button as it goes. */
  const refocusAfter = () => requestAnimationFrame(() => requestAnimationFrame(() => { if (there && !isCovered()) refocus(); }));
  const remove = (id: string) => {
    problems.set([]);
    store.unsent.writeDraft((draft) => ({ ...draft, attachments: draft.attachments.filter((item) => item.id !== id) }));
  };
  const wrongModel = () => store.unreadable(attachments(), props.editing?.asks.model);
  /** The document that goes along. */
  const document = () => props.editing ? undefined : store.along();
  let left = false;
  effect(() => {
    if (lifecycle() !== "active") left = true;
    else if (left) {
      left = false;
      back.set(true);
    }
  });
  /** What a picker is to give shows once the user is back from it, or has sent the message. */
  const reading = () => props.editing ? [] : store.unsent.draft().reading.filter(({ picking }) => !picking || back() || waits());
  const written = () => !wrongModel() && Boolean(text().trim() || attachments().length || reading().length);
  /** It was sent, and goes once its files are read. */
  const waits = () => !props.editing && Boolean(store.unsent.draft().goesTo);
  /** The message waits for the reply being written. */
  const queues = () => !props.editing && store.unsent.writing();
  const canSend = () => written() && !waits() && !store.rewinding() && (props.editing?.queued || (store.foldersGo() && (queues() || store.takesMessage())));

  /** For what is said here: the open chat, or the message that is changed instead, which goes with this field. */
  const field: DictationField = props.editing ? Symbol("editing") : store.selected().id;
  const own = () => store.dictations.of((other) => other === field);
  const dictation = () => own() ?? (typeof field === "symbol" ? undefined
    : store.dictations.of((other) => typeof other === "string" && store.unsent.together(other, store.selected().id)));
  let there = true;
  let dictated = false;
  effect(() => {
    if (dictation()) dictated = true;
    else if (dictated && platform.desktop) requestAnimationFrame(() => { if (there) { input?.focus(); input?.setSelection(text().length); } });
  });
  cleanup(() => untracked(() => {
    there = false;
    // Another chat is open by now, which may have one of its own.
    if (typeof field === "symbol") own()?.cancel();
    else own()?.leave();
  }));

  const heard = () => store.aloud.isReadingIn(store.messages());
  /** What Escape ends, one thing at a time. */
  const ends = () => dictation() ? dictation()!.cancel : props.editing ? props.onEditEnd : waits() ? holdBack : store.streaming() && !store.stopping() ? store.engine.stop : heard() ? store.aloud.stop : undefined;
  // It is stopped from anywhere in the chat, as its button may be out of view.
  effect(() => { if (heard() && !isCovered()) keymap.bind("escape", () => ends()?.(), { when: "always" }); });

  /** The user is being asked about the links in it. */
  let asking = false;
  const send = () => {
    const spoken = dictation();
    if (spoken && spoken.state().step !== "failed") return spoken.finish(!props.editing);
    if (!canSend() || asking || (props.editing && !props.editing.queued && store.streaming())) return;
    if (asksAboutLinks(store, text())) {
      asking = true;
      void askAboutLinks(store, text()).catch(() => false).then((goes) => {
        asking = false;
        refocusAfter();
        // Where the answers could not be kept, the message stays as it is.
        if (there && goes && !asksAboutLinks(store, text())) send();
      });
      return;
    }
    if (props.editing) props.editing.save(text());
    else {
      // What an input method is still composing would change the message while it waits.
      if (store.unsent.draft().reading.length) input?.commitComposition();
      const gone = store.sendDraft();
      if (!gone) return;
      if (gone === "waits") {
        announce(t("composer.waits"));
        return refocus();
      }
      if (gone === "queued") announce(t("queue.added"));
    }
    problems.set([]);
    // An input method may still be composing: end it, so the field shows the empty draft.
    input?.commitComposition();
    if (props.editing) props.onEditEnd();
  };
  /** So that two of them can be told apart. */
  const pastedName = () => {
    const { attachments, reading } = store.unsent.draft();
    const names = [...attachments, ...reading].map(({ name }) => name);
    let name = `${t("paste.name")}.txt`;
    for (let number = 2; names.includes(name); number++) name = `${t("paste.name")} ${number}.txt`;
    return name;
  };
  const holdBack = () => { store.unsent.holdBack(store.unsent.draft().goesTo!); refocus(); };
  const dictate = () => {
    if (waits()) holdBack();
    // The microphone would hear it.
    store.aloud.stop();
    void store.dictations.start(field, land);
  };
  /** Whether the service would take a message of this chat. One that is typed goes all the same, and gets its answer in the chat. */
  const canGo = (id: string) => {
    const chat = store.conversations().find((conversation) => conversation.id === id) ?? store.selected();
    return !store.expired() && !props.usedUp && !tooLong(store, store.unsent.draft(id).attachments, chat);
  };
  /** Another chat may be open by now. */
  const land = ({ text: spoken, proven, send: wanted, full }: Dictated) => {
    if (!spoken) return notify(t("dictation.empty"), "passing");
    if (typeof field === "symbol") setText(withSpoken(text(), spoken));
    else {
      store.unsent.writeDraft((draft) => ({ ...draft, text: withSpoken(draft.text, spoken) }), field);
      const gone = wanted && proven && canGo(field) && store.sendDraft(field);
      if (gone === "queued") announce(t("queue.added"));
      if (gone === "waits") announce(t("composer.waits"));
      if (gone) return problems.set([]);
    }
    announce(t("dictation.added"));
    if (!proven) notify(t("dictation.unproven"), "neutral");
    else if (full) notify(t("dictation.full"), "neutral");
    else if (wanted) notify(t("composer.unsent"), "neutral");
  };
  const researches = () => store.asks().research;
  const canResearch = () => store.researches(store.model()) && !store.selected().temporary && (researches() || !store.unsent.folders().length);
  const choosing = signal(false);
  /** A phone on its side with the keyboard up has room for one row: a line of the field, and sending. The rest is back when the keyboard goes, and stays while the list of models is open: that is part of it, and the keyboard is for its search. */
  const cramped = () => !choosing() && keyboardFrame().height > 0 && windowSize().height - keyboardFrame().height < ROOMY;
  const full = () => countOf(store.unsent.draft()) >= MAX_ATTACHMENTS;

  /** Stop has the place of Send. Once something is written they stand side by side, and only Send is filled. */
  const sending = () => <>
    <If when={store.streaming() && !props.editing?.queued}>
      <IconButton primary={!written()} label={store.stopping() ? t("composer.stopping") : t("composer.stop")} icon={icons.stop} disabled={store.stopping()} onPress={() => { store.engine.stop(); Haptics.impact("light"); refocus(); }} />
    </If>
    <If when={!store.streaming() || written()}>
      <IconButton primary label={props.editing?.queued ? t("common.save") : queues() ? t("queue.add") : t("composer.send")} icon={props.editing?.queued ? icons.check : icons.arrowUp} disabled={!canSend()} onPress={send} />
    </If>
  </>;

  const picker = () => <ModelPicker store={store} open={choosing} onReady={(open) => { chooseModel = open; }} onChosen={refocusAfter} />;
  const attach = () => (
    <If when={!props.editing}>
      <ActionMenu placement="top" label={t("composer.attach")} tooltip={<Hint label={t("composer.attach")} />} class={`size-(--height-composer) pointer-coarse:size-(--touch) items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`}
        sections={[{ actions: [
          ...(store.takePhoto ? [{ label: t("composer.photo"), icon: icons.camera, symbol: "camera" as const, disabled: full(), onSelect: () => void addPhoto(store) }] : []),
          { label: t("composer.images"), icon: icons.image, symbol: "photo", disabled: full(), onSelect: () => void addAttachments(store, t("attach.images"), pickImages).then(refocusAfter) },
          { label: t("composer.files"), icon: icons.paperclip, symbol: "paperclip", disabled: full(), onSelect: () => void addAttachments(store, t("attach.files"), pickFiles).then(refocusAfter) },
        ] }, ...(store.features().research ? [{ actions: [
          { label: t(store.selected().temporary ? "research.temporary" : !researches() && store.unsent.folders().length ? "folder.research" : !canResearch() ? "research.otherModel" : researches() ? "research.turnOff" : "research.title"), icon: icons.listChecks, symbol: "checklist" as const, disabled: !canResearch(), onSelect: () => { store.setResearching(!researches()); refocusAfter(); } },
        ] }] : [])]}>
        <Icon source={icons.plus} />
      </ActionMenu>
    </If>
  );
  /** They come in softly after a dictation. */
  const swapped = () => dictated ? createMotion({ enter: SWAP }).style : undefined;
  /** How wide the box may be: less than the window where a file is open beside the chat. */
  const room = signal(0);
  const narrow = () => (room() || windowSize().width) < 560;
  const composing = signal("");
  /** With what an input method is still composing, which the field shows too. */
  const shown = () => text() + composing();
  const measurable = () => Boolean(shown()) && shown().length <= LINE_LENGTH && !shown().includes("\n");
  /** How wide it is as one line, and the row and the buttons at its end. These are alike in both forms of the box, so it cannot go back and forth between them. */
  const line = signal(0);
  const row = signal(0);
  const end = signal(0);
  effect(() => { if (!measurable()) line.set(0); });
  const fits = () => !shown() || (measurable() && (!row() || line() <= row() - ADD - GAP - end() - 2 * BESIDE - 2));
  /** Somebody dictates into the empty field. The bar then takes its row, so that the box does not move. What went wrong needs more room. */
  const listens = () => Boolean(dictation()) && !text() && dictation()!.state().step !== "failed";
  const hasFiles = () => Boolean(attachments().length || reading().length || document());
  /** Leave room for the files and the line of tools on a phone turned on its side. The rest of the text scrolls in the field. */
  const lines = () => cramped() ? 1 : hasFiles() && isLow() ? 2 : 7;
  /** One row, as long as there is nothing but one line of words: the field between its buttons. Else the text has the whole width, and the buttons stand below it. They all stay the same ones when that changes, with the keyboard's place and an open menu. */
  const slim = () => fits() && !hasFiles() && !cramped() && !props.editing && (!dictation() || listens()) && !researches() && !problems().length && !wrongModel() && !waits();

  /** Such a chat is only read. What was written for it is back once it is restored. */
  const binned = () => Boolean(store.selected().binnedUntil);
  /** How high the notices are, without a limit. */
  const noticed = signal(0);
  const asked = () => store.folderWriter()?.questions().some(({ chat }) => chat === store.selected().id);
  const blocker = (brief?: () => void) => (
    <Blocker store={store} attachments={attachments()} onSignIn={props.onSignIn} onUnlock={props.onUnlock} usedUp={props.usedUp} unread={props.unread} codeOffer={props.codeOffer} onChooseModel={() => chooseModel?.()} onDone={() => { /* The list of models has the focus then. */ if (store.selectedModel() || !store.models().length) refocus(); }} brief={brief} />
  );

  return (
    <View onLayout={({ bounds }) => room.set(bounds.size.width)} class="w-full max-w-(--width-column) gap-2 self-center px-3 pt-1" classList={{ "pb-5": !cramped() && !isPhone && binned(), "pb-3": !cramped() && isPhone && binned(), "pb-2": !cramped() && !binned() }}>
      <If when={!cramped() || binned()}>
        {/* They scroll by themselves, so that a question keeps its room below them. */}
        <Scroll class="shrink" classList={{ "-mb-2": !noticed() }} style={{ maxHeight: Math.round(windowSize().height * (asked() ? 0.15 : 0.5)) }}>
          <View class="gap-2" onLayout={({ bounds }) => noticed.set(bounds.size.height)}>
            {blocker()}
            <Queue store={store} />
            <FormerTexts store={store} onDone={refocus} />
          </View>
        </Scroll>
        <FolderQuestion store={store} onDone={refocus} />
      </If>
      <If when={!binned()}>
      {/* Its empty places belong to the field. */}
      <View onPress={() => input?.focus()} focusable={false} accessible={false} class={`cursor-text gap-1 rounded-(--radius-composer) ${WRITING}`} classList={{ "p-1": cramped(), "p-[7px]": !cramped(), "border-dashed border-input": Boolean(store.selected().temporary) }}>
        <If when={!cramped() && props.editing}>
          <View class="flex-row items-center gap-2 pl-3">
            <Text class="min-w-0 flex-1 text-xs text-muted-foreground">{props.editing!.note}</Text>
            <IconButton ghost size="sm" label={t("composer.cancelEditing")} icon={icons.x} onPress={props.onEditEnd} />
          </View>
        </If>
        <If when={!cramped() && hasFiles()}>
          <Scroll horizontal fadingEdgeLength={FADE} keyboardShouldPersistTaps="handled" class="shrink-0 cursor-default" contentClass="flex-row gap-2 px-2 pt-2">
            <Each of={attachments()} key={({ id }) => id}>
              {(item) => (
                <View ref={(view: ViewRef) => showAdded(item().id, view)}>
                  <AttachmentChip attachment={item()} onOpen={() => props.onOpen(item())} onRemove={props.editing ? undefined : () => { remove(item().id); refocus(); }}
                    onInsert={props.editing ? undefined : (text) => { remove(item().id); input?.focus(); input?.insertText(text); }} />
                </View>
              )}
            </Each>
            <If when={document()}>{(file) => <AttachmentChip attachment={file()} about={t(store.documentFits(file()) ? "document.goes" : "document.stays")} onRemove={() => { store.unsent.holdBack(store.selected().id); store.beside.takeOff(); refocus(); }} />}</If>
            <Each of={reading()} key={({ id }) => id}>{(item) => <View ref={(view: ViewRef) => showAdded(item().id, view)}><ReadingChip reading={item()} /></View>}</Each>
          </Scroll>
        </If>
        <If when={measurable()}>
          <View accessibilityElementsHidden class="absolute size-0 overflow-hidden opacity-0" style={{ pointerEvents: "none" }}>
            <View class="absolute w-[9999px] items-start"><Text class={WRITTEN} style={{ numberOfLines: 1 }} onLayout={({ bounds }) => line.set(bounds.size.width)}>{shown()}</Text></View>
          </View>
        </If>
        <View onLayout={({ bounds }) => row.set(bounds.size.width)} class="flex-row items-center gap-1" classList={{ "flex-wrap": !cramped() || Boolean(dictation()) }}>
          {/* A line of its own, or the place that its buttons leave. */}
          <View class="min-w-0" classList={{ "flex-1": slim() || cramped(), "w-full": !slim() && !cramped(), "opacity-0": slim() && listens() }} style={{ paddingLeft: slim() ? ADD : 0 }}>
            <MessageInput
              ref={input}
              autoFocus={platform.desktop || Boolean(props.editing)}
              label={t("composer.message")}
              placeholder={props.editing || store.messages().length || store.selected().body ? undefined : t("composer.askAnything")}
              testID="composer"
              maxLines={lines()}
              value={text()}
              onChange={setText}
              onSubmit={send}
              onEscape={ends()}
              keys={props.editing || text() || dictation() ? undefined : { [EDIT_LAST_KEYS]: props.onEditLast, [REGENERATE_KEYS]: props.onRegenerate }}
              onCompositionChange={({ text }) => composing.set(text)}
              onPaste={({ text: pasted, files, uris }) => {
                if (!files.length && !uris.length) {
                  if (props.editing || full() || pasted.length < LONG_PASTE) return input?.insertText(pasted);
                  void addAttachments(store, t("attach.files"), async () => [sourceOf(new File([pasted], pastedName(), { type: "text/plain" }))]);
                } else if (!props.editing) void receive(store, { files, uris });
              }}
            />
          </View>
          <If when={cramped()}>{blocker(() => input?.blur())}</If>
          <Each of={cramped() ? [] : wrongModel() ? [...problems(), t("composer.textOnly")] : problems()}>
            {(problem) => <Text role="alert" class="w-full px-3 text-sm text-destructive">{problem}</Text>}
          </Each>
          <If when={waits() && !cramped()}>
            <View class="w-full flex-row items-center gap-2 pl-3 pr-1">
              <Text class="min-w-0 flex-1 text-sm text-muted-foreground">{t("composer.waits")}</Text>
              <Button size="xs" label={t("common.cancel")} onPress={holdBack} />
            </View>
          </If>
          <If when={!dictation()} else={<View classList={{ "w-full": !slim(), "absolute inset-0 justify-center": slim() }}><DictationBar dictation={dictation()!} sends={!props.editing} /></View>}>
            {/* Before the field to the eye, but after it for the keyboard, in one row as in two. */}
            <If when={!cramped()}><View class="cursor-default" classList={{ "absolute inset-y-0 left-0 justify-center": slim() }} style={swapped()}>{attach()}</View></If>
            <If when={!cramped() && researches() && !props.editing}><TurnedOn icon={icons.listChecks} label={t("research.on")} off={t("research.turnOff")} onPress={() => { store.setResearching(false); refocus(); }} /></If>
            <If when={!cramped() && !slim()}><View class="flex-1" /></If>
            <View onLayout={({ bounds }) => end.set(bounds.size.width)} class="min-w-0 cursor-default flex-row items-center gap-1" style={swapped()}>
              <If when={!cramped()}><DictateButton dictations={store.dictations} onPress={dictate} /></If>
              {sending()}
            </View>
          </If>
        </View>
      </View>
      <If when={!cramped()}><WorkLine store={store} asks={props.editing?.asks ?? store.asks()} short={narrow()} onDone={refocusAfter}>
        {/* The same picker stays, with its open list, whatever else of the chat changes. */}
        <If when={props.editing?.queued} else={picker()}><ModelName store={store} id={props.editing!.asks.model} /></If>
      </WorkLine></If>
      </If>
    </View>
  );
}

/** Something that models may use in the open chat, until it is pressed. */
function TurnedOn(props: { icon: IconSource; label: string; off: string; onPress: () => void }) {
  return (
    <PressTarget accessibilityLabel={props.off} tooltip={<Hint label={props.off} />} onPress={props.onPress}
      class="h-(--height-composer) min-w-(--height-composer) pointer-coarse:h-(--touch) pointer-coarse:min-w-(--touch) shrink-0 flex-row items-center justify-center gap-1.5 rounded-(--radius-control) bg-success/10 px-2.5 hover:bg-success/20 active:bg-success/30">
      <Icon source={props.icon} color={toneColor("success")} />
      <If when={windowSize().width >= 480}><Text class="text-sm font-medium text-success">{props.label}</Text></If>
    </PressTarget>
  );
}

interface UsedUp {
  text: string;
  label: string;
  use: () => void;
}

/** Of the recovery code, until one of them is pressed. */
interface CodeOffer {
  show: () => void;
  later: () => void;
}

export interface Reason { tone: Tone; icon: IconSource; text: string; retry?: string; act?: () => void; /** Puts it off. */ later?: () => void; /** Another way out. */ other?: { label: string; act: () => void }; /** What the bar above the chat says of it. */ mark?: string }

/** Why nothing can be sent now, or soon, when the reason is not in the composer itself, and what is wrong with the saved chats. */
function Blocker(props: { store: ChatStore; attachments: readonly Attachment[]; onSignIn: () => void; onUnlock?: () => void; usedUp?: UsedUp; unread?: boolean; codeOffer?: CodeOffer; onChooseModel: () => void; onDone: () => void; /** Beside the button that sends, where there is room for a sign alone. A press shows the rest: it puts the keyboard away. */ brief?: () => void }) {
  const { store } = props;
  // Said until it was read once on this device, and always in the settings.
  const told = signal(true);
  void Storage.getItem(UNKEPT).then((value) => told.set(Boolean(value)), () => {});
  const tell = () => { told.set(true); void Storage.setItem(UNKEPT, "1").catch(() => {}); };
  const failed = (clock?: boolean): Reason => ({ tone: "danger", icon: icons.shieldX, text: t(clock ? "composer.clock" : "composer.failed"), retry: t("composer.checkAgain"), mark: t("lock.failed") });
  /** A rewind that waits for its folder keeps nothing from being sent. What else does, as ever for a folder that is away, stands below it. */
  const isPaused = () => Boolean(store.rewind?.paused().has(store.selected().id));
  const reason = (): Reason | undefined => {
    const { state, clock } = store.channel();
    const selected = store.selected();
    if (props.onUnlock) return { tone: "warning", icon: icons.lock, text: t("composer.reading"), retry: t("vault.back"), act: props.onUnlock };
    if (selected.binnedUntil) return { tone: "warning", icon: icons.trash, text: t("bin.here", { date: binDate(selected) }), retry: t("bin.restore"), act: () => void restore(store, selected.id) };
    const rewind = rewindReason(store);
    if (rewind && !isPaused()) return rewind;
    if (!store.online()) return { tone: "warning", icon: icons.wifiOff, text: t("composer.offline") };
    if (state === "failed") return failed(clock);
    if (state === "unreachable") return { tone: "warning", icon: icons.wifiOff, text: t("composer.unreachable"), retry: t("common.tryAgain") };
    if (state === "verified" && store.expired()) return { tone: "warning", icon: icons.triangleAlert, text: t("error.unauthorized"), retry: t("account.again"), act: props.onSignIn };
    if (state === "verified" && props.usedUp) return { tone: "warning", icon: icons.creditCard, text: props.usedUp.text, retry: props.usedUp.label, act: props.usedUp.use };
    if (state === "verified" && store.models().length && !store.selectedModel()) {
      return { tone: "warning", icon: icons.triangleAlert, text: t("composer.modelGone"), retry: t("composer.chooseModel"), act: props.onChooseModel };
    }
    const folders = state === "verified" && folderReason(store, props.onChooseModel);
    if (folders) return folders;
    if (state === "verified" && tooLong(store, props.attachments, selected)) {
      return { tone: "warning", icon: icons.triangleAlert, text: t("composer.filesTooLong") };
    }
    if (store.folderElsewhere()) return { tone: "neutral", icon: icons.folder, text: t("folder.elsewhere") };
    if (store.unsent.lasting() === false && !told()) return { tone: "neutral", icon: icons.info, text: t("drafts.unkept"), retry: t("common.ok"), act: tell };
    return undefined;
  };
  const unread = (): Reason => ({ tone: "warning", icon: icons.triangleAlert, text: t("list.failed"), retry: t("common.tryAgain"), act: () => void store.engine.load() });
  /** Without the bar above, a failed check is named before what else is wrong. */
  const unnamed = () => isTiny() && store.channel().state === "failed" && !reason()?.mark;
  const offer = (): Reason | undefined => props.codeOffer && { tone: "neutral", icon: icons.info, text: t("vault.codeLine"), retry: t("vault.showCode"), act: props.codeOffer.show, later: props.codeOffer.later };
  const reasons = () => [...unnamed() ? [failed(store.channel().clock)] : [], isPaused() ? rewindReason(store) : undefined, reason(), offer()].filter((shown) => shown !== undefined);
  if (props.brief) {
    // A failed check is never left out, whatever else is wrong. Its words stand here when the bar above is gone.
    const first = () => store.channel().state === "failed" ? failed(store.channel().clock) : [...props.unread ? [unread()] : [], ...reasons()].find(({ tone }) => tone !== "neutral");
    return (
      <If when={first()}>
        {(current) => (
          <View role="alert" class="shrink-0">
            <PressTarget accessibilityLabel={[current().mark, current().text].filter(Boolean).join(". ")} onPress={props.brief} class={`h-(--height-composer) min-w-(--height-composer) pointer-coarse:h-(--touch) pointer-coarse:min-w-(--touch) flex-row items-center justify-center gap-1.5 rounded-(--radius-icon) px-2 ${LIT_QUIET}`}>
              <Icon source={current().icon} color={toneColor(current().tone)} />
              <If when={isTiny() && current().mark}><Text class={`text-xs font-medium ${TONE_TEXT[current().tone]}`}>{current().mark}</Text></If>
            </PressTarget>
          </View>
        )}
      </If>
    );
  }
  return (
    <>
      <If when={props.unread}><View class="px-3 py-1"><Trouble text={t("list.failed")} onAgain={() => { void store.engine.load(); props.onDone(); }} /></View></If>
      <Each of={reasons()} key={({ text }) => text}>
        {(current) => (
          <View role={current().later ? "status" : "alert"} class="min-h-11 flex-row flex-wrap items-center gap-2 rounded-(--radius-group) px-4 py-2"
            classList={{ "bg-destructive/10": current().tone === "danger", "bg-warning/10": current().tone === "warning", "bg-muted": current().tone === "neutral" }}>
            <Icon source={current().icon} color={toneColor(current().tone)} />
            <Text class="min-w-0 flex-1 basis-48 text-sm text-foreground">{current().text}</Text>
            <If when={current().retry}>{(label) => (
              <View class="flex-row items-center gap-2" classList={{ "ml-auto": Boolean(current().later ?? current().other) }}>
                <If when={current().later}>{(later) => <ReleaseButton size="xs" variant="ghost" label={t("vault.later")} onPress={() => { later()(); props.onDone(); }} />}</If>
                <If when={current().other}>{(other) => <ReleaseButton size="xs" variant="ghost" label={other().label} onPress={() => { other().act(); props.onDone(); }} />}</If>
                <ReleaseButton size="xs" label={label()} icon={current().act ? undefined : icons.rotateCw} onPress={() => { if (current().act) current().act!(); else void store.connect(); props.onDone(); }} />
              </View>
            )}</If>
          </View>
        )}
      </Each>
    </>
  );
}
