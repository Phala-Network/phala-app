import { type ClipboardItem, computed, createMotion, effect, type InputRef, linkedSignal, platform, signal, Text, untracked, View, type ViewRef, type JSX } from "nsh";
import { ActionMenu, type ActionSection, BUBBLE, Button, Icon, IconButton, icons, isPhone, LIT_QUIET, SENT, toneColor, type IconSource, Unfold, WorkingMark, WRITING } from "../ui";
import { AttachmentChip } from "./AttachmentChip";
import { AttachedInReply } from "./AttachmentSheet";
import { copyItem } from "./clipboard";
import { ReplyLock } from "./Encryption";
import { attachmentsOf, sourcesOf, textOf, textWithSources } from "./engine/tree";
import type { AssistantMessage, Attachment, Conversation, GivenFile, Message, MessagePart, PagePart, ReasoningPart, Source, ToolPart, UserMessage } from "./engine/types";
import { passagesOf } from "./engine/quote";
import { WISHES } from "./engine/wire";
import { toHtml } from "./formats";
import { errorText, t } from "./i18n";
import type { Found } from "./find";
import { asDocument, readMarkdown } from "./markdown-document";
import { type CodeFolds, FoundText, Markdown } from "./Markdown";
import { MessageInput } from "./MessageInput";
import { MessageTime, messageTime } from "./MessageTime";
import type { FileItem } from "./preview/file";
import { itemInPlaceOf, type PreviewItem } from "./preview/find";
import { FileCards } from "./preview/FileCards";
import { PreviewCard, PreviewCards } from "./preview/Preview";
import type { ReadAloud } from "./read-aloud";
import { cutShort, endedBy, shownProof } from "./reply-end";
import { type DocumentFor, isDocumentStep, isFolderStep, replyRows, type ShownPart, shownParts, workEnd } from "./reply-parts";
import type { SaveFile } from "./save-file";
import { smoothText } from "./smooth-text";
import type { ThinkingLevel } from "./thinking";
import type { ReturnedEdit } from "./unsent";
import { ComputerNote, ComputerStep, reasonOf, stepLabel, type End, filesNote, hasDetails, Line, StepDetails, stepsIcon, workLabel } from "./Computer";
import { pageDescription, PageDetails, pageSent, readingOf, UnreadLinks } from "./LinkedPage";
import { unreadLinks } from "./engine/links";
import { afterAnswer, costOf, isPlan, isResearchStart, linksFor, needsResearchAnswer, openPlan, plannedFor, startedPlan, workIn } from "./engine/research";
import { PlanCard, ReadSources, type ResearchOffer, ResearchStep, SteerBar, WorkLine } from "./Research";
import { WebSearch } from "./WebSearch";

export interface MessageActions {
  busy: () => boolean;
  openAttachment: (attachment: Attachment) => void;
  ready: () => boolean;
  /** On phones, where the message field is the place for it. */
  edit: (message: UserMessage) => void;
  /** Sends a message again with another text. `again`: the edit that had come back, if it is one. */
  sendEdited: (message: UserMessage, text: string, again?: string) => void;
  /** What the user is asked about such a text before it goes, if anything. False when it is not to go. */
  askFirst: (text: string) => Promise<boolean> | undefined;
  /** Whether the chosen model cannot read what is attached. */
  unreadable: (message: UserMessage) => boolean;
  /** Asks for another version, with what should be different if anything. */
  retry: (message: AssistantMessage, wish?: string) => void;
  /** Other levels of thinking for another version. */
  thinking: () => readonly ThinkingLevel[];
  rethink: (message: AssistantMessage, level: string) => void;
  chooseModel: (message: AssistantMessage) => void;
  sayWish: (message: AssistantMessage) => void;
  resume: (message: AssistantMessage) => void;
  stop: () => void;
  switchVersion: (message: Message, step: number) => void;
  /** Starts a new chat with everything up to a reply. A temporary chat has no such copy. */
  branch?: (message: AssistantMessage) => void;
  remove: (message: Message) => void;
  /** Absent where nothing can be written. */
  quote?: (passage: string) => void;
  /** What was kept for later chats of the message with this id. */
  remembered: (id: string) => readonly string[];
  openMemory: () => void;
  /** Opens something the reply made beside the chat. */
  preview: (item: PreviewItem | FileItem) => void;
  /** Its parts as this device knows them, where it has folders. */
  partsOf?: (message: AssistantMessage) => readonly MessagePart[];
  /** The files that it made in a folder, where this device may have them. */
  created: (message: Message) => readonly FileItem[];
  documentFor?: DocumentFor;
  openDocument?: (id: string) => void;
  /** Opens a copy of a reply beside the chat, to write in. Absent where that cannot be done. */
  write?: (message: AssistantMessage) => void;
  /** Opens a file that the model gave beside the chat. */
  openGiven: (message: Message, file: GivenFile) => void;
  /** Which version of a file in the chat it is. */
  fileVersion: (message: Message, file: GivenFile) => Version;
  /** Whether the computer has been used before. */
  knowsComputer: () => boolean;
  /** Saves a file that the model gave. */
  saveGiven: (file: GivenFile) => Promise<void>;
  /** Absent where the provider has no page for it. */
  openBilling?: () => void;
  signIn: () => void;
  /** Absent where the service does no research. */
  research?: {
    /** For the card of a plan: this one, or that of a research. */
    offer: (planId: string, model: string) => ResearchOffer;
    /** Opens the card of a research again, to change or repeat it. */
    again: (start: UserMessage) => void;
    steer: (reply: AssistantMessage, said: { text?: string; finish?: boolean }) => Promise<void>;
  };
}

/** Which version of a message is shown, counted from 1. */
export interface Version {
  index: number;
  count: number;
}

function Action(props: { ref?: (button: ViewRef) => void; label: string; about?: string; icon: IconSource; disabled?: boolean; onPress: () => void }) {
  return <IconButton ref={props.ref} ghost muted size="sm" label={props.label} about={props.about} icon={props.icon} disabled={props.disabled} onPress={props.onPress} />;
}

function ActionsButton(props: { label: string; icon: IconSource; sections: readonly ActionSection[] }) {
  return (
    <ActionMenu label={props.label} sections={props.sections}
      class={`size-(--height-icon) pointer-coarse:size-(--touch) items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`}>
      <Icon source={props.icon} size={16} muted />
    </ActionMenu>
  );
}

/** What can be done with a message, where a pointer or the keyboard is at it. Its place stays. */
const REVEALED = "opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 pointer-coarse:opacity-100";

/** The message last copied, shown by a check for a moment. List cells are reused, so it is kept by id. */
const copied = signal("");
async function copy(id: string, item: ClipboardItem) {
  if (!await copyItem(item)) return;
  copied.set(id);
  setTimeout(() => { if (copied() === id) copied.set(""); }, 1600);
}

/** Apps that take formatting get it, others the Markdown. */
export const copyReply = (message: AssistantMessage) =>
  copy(message.id, { text: textWithSources(message), html: toHtml(readMarkdown(textWithSources(message), sourcesOf(message))) });

function Versions(props: { message: Message; version: Version; actions: MessageActions }) {
  let earlier: ViewRef | undefined;
  let later: ViewRef | undefined;
  const go = (step: number) => {
    props.actions.switchVersion(props.message, step);
    // At the first and the last one the button just pressed is off, which would lose the focus.
    requestAnimationFrame(() => (props.version.index === 1 || (step > 0 && props.version.index < props.version.count) ? later : earlier)?.focus());
  };
  return (
    <If when={props.version.count > 1}>
      <View role="group" class="flex-row items-center" accessibilityLabel={t("message.version", { ...props.version })}>
        <Action ref={(button) => { earlier = button; }} label={t("message.earlier")} icon={icons.chevronLeft} disabled={props.version.index === 1 || props.actions.busy()} onPress={() => go(-1)} />
        <Text class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${props.version.index}/${props.version.count}`}</Text>
        <Action ref={(button) => { later = button; }} label={t("message.later")} icon={icons.chevronRight} disabled={props.version.index === props.version.count || props.actions.busy()} onPress={() => go(1)} />
      </View>
    </If>
  );
}

/** Actions that are rarely needed. */
function More(props: { message: Message; actions: MessageActions; /** Begins to read it aloud, where that has no button of its own. */ onAloud?: () => void }) {
  const sections = (): ActionSection[] => {
    const { message, actions: { branch, quote, remove, busy }, onAloud } = props;
    const text = textOf(message);
    const disabled = busy();
    const further = [
      ...onAloud ? [{ label: t("aloud.start"), icon: icons.volume, symbol: "speaker.wave.2", onSelect: onAloud }] : [],
      // Elsewhere what is marked can be quoted. An entry of ours would take Android's own, such as Share, out of the menu of a selection.
      ...platform.os === "android" && text && quote ? [{ label: t("message.quote"), icon: icons.textQuote, symbol: "text.quote", onSelect: () => quote(text) }] : [],
      ...message.role === "assistant" && text && message.status !== "streaming" && props.actions.write ? [{ label: t("document.write"), icon: icons.pencil, symbol: "square.and.pencil", onSelect: () => props.actions.write!(message) }] : [],
      ...message.role === "assistant" && text && branch ? [{ label: t("message.branch"), icon: icons.split, symbol: "arrow.triangle.branch", disabled, onSelect: () => branch(message) }] : [],
    ];
    return [
      ...further.length ? [{ title: messageTime(message), actions: further }] : [],
      { title: further.length ? undefined : messageTime(message), actions: [{ label: t("message.delete"), icon: icons.trash, symbol: "trash", destructive: true, disabled, onSelect: () => remove(message) }] },
    ];
  };
  return <ActionsButton label={t("message.more")} icon={icons.ellipsis} sections={sections()} />;
}

/** Where a deleted message was, while others still follow it. */
export function DeletedMessage(props: { message: Message; version: Version; actions: MessageActions }) {
  return (
    <View class="min-h-7 flex-row flex-wrap items-center gap-2 py-2" classList={{ "justify-end": props.message.role === "user" }}>
      <Note text={t("message.deleted")} />
      <Versions message={props.message} version={props.version} actions={props.actions} />
    </View>
  );
}

export type Edits = ReturnType<typeof createEdits>;

/** The messages being edited in their place, by id, in all chats: they stay while another one is open. `onEnd` is told of each that is given up or sent, with the id of one that had come back. */
export function createEdits(onEnd: (isSent: boolean, returned?: string) => void) {
  const edits = signal<Readonly<Record<string, { before: string; text: string; back?: () => void; returned?: string }>>>({});
  const entered = signal<string | undefined>(undefined);
  return {
    text: (id: string) => edits()[id]?.text,
    /** Goes on with what is written there already. `back` takes the focus if it is cancelled. */
    begin: (id: string, text: string, back?: () => void) => {
      edits.update((all) => ({ ...all, [id]: { ...(all[id] ?? { before: text, text }), back } }));
      entered.set(id);
    },
    /** The edits that were sent and never arrived. None takes the focus, and one that is not among them any more is closed. Of several for one message the next shows once the first is sent or given up. */
    bringBack: (returned: readonly ReturnedEdit[]) => edits.update((all) => {
      const next = Object.fromEntries(Object.entries(all).filter(([, edit]) => !edit.returned));
      const shown = (id: string) => Object.entries(all).find(([, edit]) => edit.returned === id);
      // What is written in a field stays, and goes where its message is shown.
      for (const { id, at, text } of [...returned].sort((a, b) => Number(Boolean(shown(b.id))) - Number(Boolean(shown(a.id))))) {
        const [from, edit] = shown(id) ?? [at, { before: "", text, returned: id }];
        next[next[at] ? from : at] ??= edit;
      }
      return next;
    }),
    returned: (id: string) => edits()[id]?.returned,
    back: (id: string) => edits()[id]?.back,
    /** The one whose field is to take the focus. Not by `autoFocus`: scrolled back into view, the field would take it again. */
    entered,
    write: (id: string, text: string) => edits.update((all) => all[id] ? { ...all, [id]: { ...all[id], text } } : all),
    end: (id: string, isSent = false) => {
      const returned = edits()[id]?.returned;
      edits.update(({ [id]: _, ...others }) => others);
      onEnd(isSent, returned);
    },
    /** Whether something is written that was not sent. */
    any: () => Object.values(edits()).some(({ before, text }) => text !== before),
  };
}

function Attached(props: { of: readonly Attachment[]; actions: MessageActions }) {
  return (
    <View class="mb-1 max-w-full flex-row flex-wrap items-end justify-end gap-2">
      <Each of={props.of} key={({ id }) => id}>{(item) => <AttachmentChip attachment={item()} onOpen={() => props.actions.openAttachment(item())} />}</Each>
    </View>
  );
}

export function SentMessage(props: { message: UserMessage; version: Version; found: (place: number) => Found | undefined; edits: Edits; actions: MessageActions }) {
  const text = () => textOf(props.message);
  const researchStart = () => isResearchStart(props.message);
  /** The first passage in the user's own words. */
  const own = () => pieces().flatMap(({ passages }) => passages).find(({ quote }) => !quote)?.place;
  /** What was attached and what was written, in their order. A message from another app may have a picture after its text. */
  const pieces = computed(() => {
    const all: { attachments: Attachment[]; passages: { quote: boolean; text: string; place: number }[] }[] = [];
    let place = 0;
    for (const part of props.message.parts) {
      const attachments = attachmentsOf({ ...props.message, parts: [part] });
      const passages = part.type === "text" ? passagesOf(part.text).map((passage) => ({ ...passage, place: place++ })) : [];
      const last = all.at(-1);
      if (last && Boolean(last.passages.length) === Boolean(passages.length)) { last.attachments.push(...attachments); last.passages.push(...passages); }
      else if (attachments.length || passages.length) all.push({ attachments, passages });
    }
    return all;
  });
  const editing = () => props.edits.text(props.message.id) !== undefined;
  let pencil: ViewRef | undefined;
  const edit = () => {
    // The steps are changed on their card, which says what they cost.
    if (props.message.research?.steps && props.actions.research) return props.actions.research.again(props.message);
    if (isPhone) return props.actions.edit(props.message);
    props.edits.begin(props.message.id, text());
  };
  const cancel = () => {
    const back = props.edits.back(props.message.id);
    props.edits.end(props.message.id);
    requestAnimationFrame(() => back ? back() : pencil?.focus());
  };
  /** One that was just sent comes up from the message box. */
  const motion = createMotion(untracked(() => Date.now() - props.message.createdAt < 1200) ? { enter: SENT } : {});
  return (
    <View style={motion.style} class="group/message items-end gap-1 pb-1 pt-2">
      <If when={editing() && attachmentsOf(props.message).length}><Attached of={attachmentsOf(props.message)} actions={props.actions} /></If>
      <If when={!editing()} else={<EditedMessage message={props.message} edits={props.edits} actions={props.actions} onCancel={cancel} />}>
      <If when={researchStart()}><Text class="text-xs text-muted-foreground">{t("research.started")}</Text></If>
      <If when={!researchStart()}><Each of={pieces()}>{(piece) => <If when={piece().passages.length} else={<Attached of={piece().attachments} actions={props.actions} />}>
        <View class={BUBBLE}>
          <Each of={piece().passages}>
            {(passage) => (
              <View classList={{ "border-l-2 border-input pl-3": passage().quote }}>
                <If when={!props.found(passage().place)} else={
                  <FoundText selectable document={asDocument(passage().text)} found={props.found(passage().place)}
                    class={passage().quote ? "text-sm text-muted-foreground" : "text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground"} />
                }>
                {/* A heading, as over a reply. Without a role a browser leaves the label out. */}
                <Text role={passage().place === own() ? "header" : undefined} accessibilityLevel={passage().place === own() ? 2 : undefined}
                  accessibilityLabel={passage().quote ? t("message.quoted", { text: passage().text }) : passage().place === own() ? t("message.sent", { text: passage().text }) : undefined}
                  class="select-text" classList={{ "text-sm text-muted-foreground": passage().quote, "text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground": !passage().quote }}>{passage().text}</Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>}</Each></If>
      <View class={`-mr-2 flex-row items-center ${REVEALED}`}>
        <MessageTime message={props.message} />
        <Versions message={props.message} version={props.version} actions={props.actions} />
        <If when={text()}>
          <Action label={copied() === props.message.id ? t("common.copied") : t("message.copy")} icon={copied() === props.message.id ? icons.check : icons.copy}
            onPress={() => void copy(props.message.id, { text: text() })} />
        </If>
        <Action ref={(button) => { pencil = button; }} label={t("message.edit")} icon={icons.pencil} disabled={props.actions.busy() || !props.actions.ready()} onPress={edit} />
        <More message={props.message} actions={props.actions} />
      </View>
      </If>
    </View>
  );
}

/** The field in the place of a message. */
function EditedMessage(props: { message: UserMessage; edits: Edits; actions: MessageActions; onCancel: () => void }) {
  let field: InputRef | undefined;
  const text = () => props.edits.text(props.message.id) ?? "";
  effect(() => {
    if (props.edits.entered() !== props.message.id) return;
    props.edits.entered.set(undefined);
    requestAnimationFrame(() => { field?.focus(); field?.setSelection(text().length); });
  });
  const unreadable = () => props.actions.unreadable(props.message);
  const canSend = () => !props.actions.busy() && props.actions.ready() && !unreadable() && Boolean(text().trim() || attachmentsOf(props.message).length);
  let asking = false;
  const send = (asked = false) => {
    if (!canSend() || asking) return;
    const edited = text();
    const answer = asked ? undefined : props.actions.askFirst(edited);
    if (answer) {
      asking = true;
      void answer.then((goes) => { asking = false; if (goes) send(true); });
      return;
    }
    const again = props.edits.returned(props.message.id);
    props.edits.end(props.message.id, true);
    props.actions.sendEdited(props.message, edited, again);
  };
  return (
    <View class={`w-full gap-1 rounded-(--radius-composer) ${WRITING} p-1.5`}>
      <MessageInput ref={field} label={t("message.edit")} testID="edited" maxLines={12} value={text()} onChange={(value) => props.edits.write(props.message.id, value)} onSubmit={send} onEscape={props.onCancel} />
      <If when={unreadable()}><Text role="alert" class="px-3 text-sm text-destructive">{t("composer.textOnly")}</Text></If>
      <View class="flex-row justify-end gap-2">
        <Button label={t("common.cancel")} onPress={props.onCancel} />
        <Button variant="primary" label={t("composer.send")} disabled={!canSend()} onPress={send} />
      </View>
    </View>
  );
}

type Unfolded = ReturnType<typeof createUnfolded>;

/** Which thoughts, searches and steps are shown whole, by message and place among its parts. List cells are reused, so it is kept outside of them. */
export function createUnfolded() {
  const keys = signal<Readonly<Record<string, boolean>>>({});
  const key = (message: string, index: number) => `${message} ${index}`;
  return {
    has: (message: string, index = 0) => Boolean(keys()[key(message, index)]),
    toggle: (message: string, index = 0) => keys.update((all) => ({ ...all, [key(message, index)]: !all[key(message, index)] })),
  };
}

/** Whether its earlier messages are being summarised. */
export const makingRoom = (chat?: Conversation) => Boolean(chat?.compactions?.some(({ status }) => status === "streaming"));

/** Whether what this names goes on for more than half a second. */
function takesLong(what: () => string | undefined) {
  const long = linkedSignal(() => { what(); return false; });
  effect(() => {
    if (!what()) return;
    const timer = setTimeout(() => long.set(true), 500);
    return () => clearTimeout(timer);
  });
  return long;
}

/** The place of a research's work among what is unfolded: behind every part. */
const WORK = -1;
/** A reply shown so soon after it was asked for was asked for here. */
const NEW = 2000;

export function Reply(props: {
  message: AssistantMessage;
  version: Version;
  /** The message it answers is still there, so it can be asked for again. */
  asked: boolean;
  /** Nothing follows it, so it can go on. */
  last: boolean;
  /** Its stream is lost for now. */
  reconnecting: boolean;
  /** Earlier messages are being summarised. */
  makingRoom: boolean;
  modelName: string;
  temporary: boolean;
  saveFile?: SaveFile;
  sample?: string;
  unfolded: Unfolded;
  folds?: CodeFolds;
  /** What was found in the part at this place. */
  found?: (index: number) => Found | undefined;
  /** Whether the search has gone to this code, which then shows. */
  searched?: (code: string) => boolean;
  aloud: ReadAloud;
  /** Whether the user still has the reply with this id in front of them. Reading it ends with that. */
  shown: (id: string) => boolean;
  /** What can be done with it besides copying and hearing it. Absent beside the page. */
  actions?: MessageActions;
  /** For a plan or a research: the chat it is in, and what can be done there. */
  research?: { chat: Conversation; offer?: () => ResearchOffer; steer?: (said: { text?: string; finish?: boolean }) => Promise<void> };
  /** In place of showing its proof here. */
  onProof?: () => void;
}) {
  const streaming = () => props.message.status === "streaming";
  const stopping = () => props.message.run.state === "cancelling";
  /** The model could not read it all. The question is sent again once there is room. */
  const waiting = () => props.last && props.makingRoom && props.message.error?.kind === "contextTooLong";
  const text = () => textOf(props.message);
  const reading = () => props.aloud.isReading(props.message.id);
  const canRead = () => Boolean(text()) && props.aloud.available(props.message);
  const read = () => props.aloud.start(props.message, props.shown);
  /** On a phone the row has no room for another button. */
  const more = (actions: MessageActions) => <More message={props.message} actions={actions} onAloud={isPhone && canRead() && !reading() ? read : undefined} />;
  /** Then it is beside what can be done about the error. */
  const moreAtError = () => Boolean(props.message.error) && props.message.error?.kind !== "verification" && !waiting();
  /** Its last step in a folder got no answer, as the user or this computer was away. */
  const unanswered = () => { const last = props.message.parts.at(-1); return isFolderStep(last) && last.state === "input-available"; };
  /** As they are stored. What one shows may be less: `shown`. */
  const parts = () => props.actions?.partsOf?.(props.message) ?? props.message.parts;
  const requested = () => props.research ? linksFor(props.research.chat, props.message) : [];
  const planned = () => props.research?.offer && openPlan(props.research.chat, props.message, text());
  const work = computed(() => workIn(parts()));
  /** Open while it goes on, and folded behind its line once the report is there, unless the user says otherwise. */
  const workOpen = () => props.unfolded.has(props.message.id, WORK) !== (streaming() || !text());
  /** After clarification keep a second round of questions out of the chat, even while streaming. */
  const onlyPlan = () => {
    const steps = planned();
    if (props.research?.offer && afterAnswer(props.research.chat, props.message)) return streaming() || Boolean(steps);
    return steps && text().split("\n").filter((line) => line.trim()).length === steps.length;
  };
  const started = () => Boolean(props.research?.chat && startedPlan(props.research.chat, props.message));
  /** Each part that shows, with its place among all. */
  const resolved = computed(() => shownParts(parts(), { documentFor: props.actions?.documentFor, reply: props.message.id, requested: requested() }));
  const visible = computed(() => onlyPlan() ? [] : resolved()
    .filter(({ index, part }) => (index >= work() || workOpen()) && (!started() || part.type !== "text")));
  const shown = computed(() => replyRows(visible()));
  const brokenStep = (index: number) => {
    const step = parts()[index];
    return step?.type === "step" && step.notes === undefined && (!streaming() || parts().slice(index + 1).some(({ type }) => type === "step"));
  };
  /** The linked pages that the finished reply was written without. */
  const unread = () => { const chat = props.research?.chat; return chat && props.message.status === "done" && !isPlan(chat, props.message) ? unreadLinks(requested(), parts()) : []; };
  const price = () => props.research?.offer?.().price;
  /** A research that broke off goes on behind its last notes. */
  const goesOn = () => props.last && work() > 0 && !streaming() && props.message.status !== "done";
  const sources = computed(() => sourcesOf(props.message));
  let there: { id: string; parts: number } | undefined;
  /** Whether a part begins in front of the reader: any of a new reply, and of another one those that were not there from the start. */
  const fresh = (index: number) => untracked(() => {
    const { id, createdAt, parts } = props.message;
    if (there?.id !== id) there = { id, parts: Date.now() - createdAt < NEW ? 0 : parts.length };
    return index >= there.parts;
  });
  /** The card in place of a page or document, once it can be opened. */
  const instead = (code: string) => {
    const { actions, message } = props;
    const item = actions && !props.searched?.(code) ? itemInPlaceOf(message, code) : undefined;
    return item && (() => <PreviewCard item={item} onOpen={actions!.preview} />);
  };
  /** The model has yet to write its first words, or reads what a search or a step gave. */
  const thinking = () => {
    const last = resolved().at(-1)?.part;
    return onlyPlan() || !last || (last.type === "search" && Boolean(last.sources ?? last.error)) || (last.type === "page" && Boolean(last.read ?? last.error)) || last.type === "step" || last.type === "steer" || (last.type === "tool" && last.state !== "input-available");
  };
  /** Whether the last words are still coming to the page. What stands below them waits, as it would be pushed down. */
  const flows = signal(false);
  const settled = () => !streaming() && !flows();
  const writing = () => streaming() && !stopping() && props.message.run.writingDocument;
  /** The part being written now. */
  const active = (place: number) => {
    const row = shown()[place];
    return streaming() && !stopping() && (row?.work?.at(-1) ?? row)?.index === visible().at(-1)?.index;
  };
  const ended = computed(() => workEnd({ ...props.message, parts: parts() }));
  const endOf = (steps: readonly ShownPart[]) => steps.some(({ index }) => index === ended()?.index) ? ended()!.how : undefined;
  const early = () => cutShort(props.message, props.temporary);
  const proof = () => shownProof(props.message);
  /** The reply whose check has yet to end. */
  const unchecked = computed(() => proof()?.state === "verifying" ? props.message.id : undefined);
  /** These take long enough to say so. Until then their place stays empty, as words that show for a moment only flicker. */
  const slow = takesLong(unchecked);
  const stopsSlowly = takesLong(() => stopping() ? props.message.id : undefined);
  /** Whether the reader saw it being written, and so sees its foot come. */
  let seen = false;
  effect(() => { if (streaming()) seen = true; });
  /** The last reply shows what can be done with it, one that is read aloud how to stop that, and one without a proof that it lacks it. */
  const revealed = () => props.last || reading() || (proof() && proof()?.state !== "verified") ? "" : REVEALED;
  return (
    <View class="group/message gap-2 pb-2">
      <Text role="header" accessibilityLevel={2} accessibilityLabel={t("message.from", { model: props.modelName })} class="truncate text-sm font-medium text-muted-foreground">{props.modelName}</Text>
      <If when={work()}><WorkLine message={props.message} of={props.research && plannedFor(props.research.chat, props.message)?.length} cost={streaming() || !price() ? undefined : costOf(props.message, price()!)} open={workOpen()} onToggle={() => props.unfolded.toggle(props.message.id, WORK)} /></If>
      <Each of={shown().map(({ index }) => index)}>
        {(index, place) => <If when={shown()[place()]?.work} else={<Part part={shown()[place()]?.part} broken={brokenStep(index())} sources={sources()} active={active(place())} complete={props.message.status === "done"} onFlow={place() === shown().length - 1 ? flows.set : undefined} fresh={fresh(index())} lost={props.reconnecting} open={props.unfolded.has(props.message.id, index())} onToggle={() => props.unfolded.toggle(props.message.id, index())} folds={props.folds} saveFile={props.saveFile} found={props.found?.(index())} instead={instead} />}>
          {(steps) => <Steps steps={steps()} writing={active(place()) && writing()} onDocument={props.actions?.openDocument} onText={props.actions && ((page) => props.actions?.preview(readingOf(props.message.id, page)))} active={active(place())} end={endOf(steps())} lost={props.reconnecting} isOpen={(index) => props.unfolded.has(props.message.id, index)} onToggle={(index) => props.unfolded.toggle(props.message.id, index)} />}
        </If>}
      </Each>
      <If when={planned()}>{(steps) => <PlanCard id={props.message.id} steps={steps()} offer={props.research!.offer!()} />}</If>
      <If when={settled() && props.last && !planned() && props.research && isPlan(props.research.chat, props.message) && props.message.status === "done" && !needsResearchAnswer(props.research.chat)}><Note text={t("research.noPlan")} /></If>
      <If when={streaming() && !stopping() && work() === parts().length && work() ? props.research?.steer : undefined}>{(steer) => <SteerBar steer={steer()} />}</If>
      <If when={settled() && unread().length}><UnreadLinks links={unread()} /></If>
      <If when={settled() && work() && text()}><ReadSources message={props.message} /></If>
      <If when={(streaming() || settled()) && !planned() ? props.actions : undefined}>{(actions) => <PreviewCards message={props.message} onOpen={actions().preview} />}</If>
      <FileCards message={props.message} versionOf={props.actions && ((file) => props.actions!.fileVersion(props.message, file))} onOpen={props.actions && ((file) => props.actions!.openGiven(props.message, file))} onSave={props.saveFile && props.actions?.saveGiven}
        created={props.actions?.created(props.message)} onCreated={props.actions?.preview} />
      {/* As high as the lines that may take its place, with the mark where theirs is. The line of steps has its own. */}
      <If when={writing() && !shown().at(-1)?.work}><Line label={t("document.changing")} icon="document" active opens={false} onToggle={() => {}} /></If>
      <If when={streaming() && !stopping() && !writing() && thinking() && !shown().at(-1)?.work}><View class="min-h-7 pointer-coarse:min-h-(--touch) justify-center"><WorkingMark working /></View></If>
      <If when={streaming() && !stopping() && props.reconnecting}><Note text={t("message.reconnecting")} /></If>
      <If when={stopping() && (props.reconnecting || stopsSlowly())}><Note text={t(props.reconnecting ? "message.stopsLater" : "message.stopping")} /></If>
      <If when={settled()}><ComputerNote message={props.message} known={Boolean(props.actions?.knowsComputer())} /></If>
      <If when={settled() ? filesNote(props.message) : undefined}>{(note) => <View role="status"><Note text={note()} /></View>}</If>
      <If when={settled() && early()}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Note text={early()!} />
          <If when={props.last && !goesOn() && (text() || props.asked) ? props.actions : undefined}>
            {(actions) => <Button size="xs" label={text() ? t("message.continue") : t("common.tryAgain")} disabled={actions().busy() || !actions().ready()}
              onPress={() => (text() ? actions().resume : actions().retry)(props.message)} />}
          </If>
        </View>
      </If>
      <If when={settled() && goesOn() ? props.actions : undefined}>
        {(actions) => <View class="flex-row flex-wrap items-center gap-2"><Note text={t("research.stays")} /><Button size="xs" label={t("research.goOn")} disabled={actions().busy() || !actions().ready()} onPress={() => actions().resume(props.message)} /></View>}
      </If>
      <If when={settled() ? endedBy(props.message) : undefined}>{(end) => <Note text={end()} />}</If>
      <If when={waiting()}><View role="status"><Note text={t("compact.waiting")} /></View></If>
      <If when={waiting() ? undefined : props.message.error}>
        {(error) => (
          <View role="alert" class="flex-row items-start gap-2 rounded-(--radius-group) bg-destructive/10 px-4 py-3">
            <View class="pt-0.5"><Icon source={error().kind === "verification" ? icons.shieldX : icons.triangleAlert} color={toneColor("danger")} /></View>
            <View class="min-w-0 flex-1 gap-2">
              <Text class="text-sm text-foreground">{error().kind === "timeout" && unanswered() ? t("folderStep.expired") : errorText(error().kind)}</Text>
              <If when={error().kind === "verification" ? undefined : props.actions}>
                {(actions) => (
                  <View class="flex-row gap-2">
                    <If when={error().kind === "quota" ? actions().openBilling : undefined}>{(open) => <Button size="xs" label={t("common.billing")} icon={icons.creditCard} onPress={() => open()()} />}</If>
                    <If when={error().kind === "unauthorized"}><Button size="xs" label={t("account.again")} onPress={actions().signIn} /></If>
                    <If when={props.asked}><Button size="xs" label={t("common.tryAgain")} icon={icons.rotateCw} disabled={actions().busy() || !actions().ready()} onPress={() => actions().retry(props.message)} /></If>
                    {more(actions())}
                  </View>
                )}
              </If>
            </View>
          </View>
        )}
      </If>
      <If when={settled() || (streaming() && proof())}>
        <Unfold still={!seen}><View class={`-ml-2 flex-row flex-wrap items-center ${revealed()}`}>
          <If when={!streaming()}>
            <If when={props.actions}>{(actions) => <Versions message={props.message} version={props.version} actions={actions()} />}</If>
            <If when={text()}>
              <Action label={copied() === props.message.id ? t("common.copied") : t("message.copyReply")} icon={copied() === props.message.id ? icons.check : icons.copy}
                onPress={() => void copyReply(props.message)} />
            </If>
            <If when={reading() || (canRead() && !(isPhone && props.actions))}>
              <Action label={t(reading() ? "aloud.stop" : "aloud.start")} about={reading() ? undefined : t("aloud.about")} icon={reading() ? icons.stop : icons.volume}
                onPress={() => { if (reading()) props.aloud.stop(); else read(); }} />
            </If>
            <If when={!props.message.error && props.asked ? props.actions : undefined}>{(actions) => <Again message={props.message} actions={actions()} />}</If>
            <If when={moreAtError() ? undefined : props.actions}>{(actions) => more(actions())}</If>
          </If>
          <If when={proof()}>
            {(verification) => (
              <View classList={{ invisible: verification().state === "verifying" && !slow() }}>
                <ReplyLock message={props.message} verification={verification()} modelName={props.modelName} sample={props.sample} saveFile={props.saveFile} onPress={props.onProof} />
              </View>
            )}
          </If>
          <If when={!streaming()}><MessageTime message={props.message} /></If>
        </View></Unfold>
      </If>
    </View>
  );
}

/** Asks for another version of a reply. The earlier ones stay. */
function Again(props: { message: AssistantMessage; actions: MessageActions }) {
  const { actions } = props;
  const disabled = () => actions.busy() || !actions.ready();
  const sections = (): ActionSection[] => {
    const { message } = props;
    const written = Boolean(textOf(message));
    return [
      { actions: [
        { label: t("common.tryAgain"), icon: icons.refreshCw, symbol: "arrow.clockwise", onSelect: () => actions.retry(message) },
        ...written ? [
          { label: t("again.shorter"), icon: icons.listMinus, symbol: "text.badge.minus", onSelect: () => actions.retry(message, WISHES.shorter) },
          { label: t("again.longer"), icon: icons.listPlus, symbol: "text.badge.plus", onSelect: () => actions.retry(message, WISHES.longer) },
        ] : [],
      ] },
      { actions: [
        { label: t("again.model"), icon: icons.bot, symbol: "cpu", onSelect: () => actions.chooseModel(message) },
        ...written ? [{ label: t("again.say"), icon: icons.pencil, symbol: "pencil", onSelect: () => actions.sayWish(message) }] : [],
      ] },
      ...actions.thinking().length ? [{ title: t("thinking.title"), actions: actions.thinking().map(({ value, name }) => ({ label: t(name), onSelect: () => actions.rethink(message, value) })) }] : [],
    ];
  };
  return (
    <If when={!disabled()} else={<Action label={t("message.regenerate")} icon={icons.refreshCw} disabled onPress={() => {}} />}>
      <ActionsButton label={t("message.regenerate")} icon={icons.refreshCw} sections={sections()} />
    </If>
  );
}

/**
 * A thought, a step, or several of them in one line. It stays the same line when the next one comes, so what was
 * opened stays open, and the focus stays on it.
 */
function Steps(props: { steps: readonly ShownPart[]; writing?: boolean; onDocument?: MessageActions["openDocument"]; onText?: (page: PagePart) => void; active: boolean; /** How the work ended with these, if not well. */ end?: End; /** Whether the stream is lost for now. */ lost: boolean; /** By place among the reply's parts. */ isOpen: (index: number) => boolean; onToggle: (index: number) => void }) {
  /** Apart from those of its steps, and from `WORK`. */
  const all = () => -2 - props.steps[0]!.index;
  const tools = computed(() => props.steps.flatMap(({ part }) => part.type === "tool" ? part : []));
  const pages = computed(() => props.steps.flatMap(({ part }) => part.type === "page" ? part : []));
  const documents = computed(() => tools().some(isDocumentStep));
  const several = () => props.steps.length > 1;
  const at = (place: number) => props.steps[place]?.part;
  const page = (place: number) => { const part = at(place); return part?.type === "page" ? part : undefined; };
  const step = (place: number) => { const part = at(place); return part?.type === "tool" ? part : undefined; };
  const thought = (place: number) => { const part = at(place); return part?.type === "reasoning" ? part : undefined; };
  const isLast = (place: number) => props.active && !props.writing && place === props.steps.length - 1;
  const thinks = () => Boolean(thought(props.steps.length - 1));
  /** The only one, which opens with the line. */
  const only = () => several() ? undefined : at(0);
  const documentId = (part: ToolPart) => part.state === "output-available" && part.output?.text;
  const openDocument = (part: ToolPart) => { const id = documentId(part); if (id) props.onDocument?.(id); };
  const label = () => tools().length || pages().length
    ? workLabel(pages().length ? pages() : tools(), { thinks: thinks(), active: props.active, end: props.end })
    : thoughtLabel(thought(0)!, props.active);
  const reason = (part: ToolPart) => part.error || (!props.active && part.state === "input-available") ? reasonOf(part) : "";
  const icon = () => pages().length ? "link" : documents() ? "document" : tools().length ? stepsIcon(tools()) : "thought";
  const onlyPage = () => several() ? undefined : page(0);
  const toggle = () => {
    const part = only();
    if (part?.type === "tool" && isDocumentStep(part)) return openDocument(part);
    // Should another one come, this one is open among them.
    if (only() && props.isOpen(props.steps[0]!.index) === props.isOpen(all())) props.onToggle(props.steps[0]!.index);
    props.onToggle(all());
  };
  const opens = () => {
    const part = only();
    if (part?.type === "page") return pageSent(part);
    if (part?.type !== "tool") return true;
    return isDocumentStep(part) ? Boolean(documentId(part) && props.onDocument) : hasDetails(part);
  };
  const open = () => props.isOpen(all()) && opens();
  return (
    // A file that it gave is among those below the reply.
    <If when={props.active || !(only() && step(0)?.output?.file)}>
      <View class="gap-2">
        <Line label={props.writing ? t("document.changing") : label()} accessibilityLabel={props.writing ? undefined : pageDescription(onlyPage())} icon={icon()} active={props.active} open={!several() && documents() ? undefined : open()} opens={opens()} onToggle={toggle}>
          <If when={pages().some(({ read }) => read?.more)}><Text class="text-xs text-muted-foreground">{t("links.shortened")}</Text></If>
          <If when={props.writing ? undefined : only() && thought(0)}>{(part) => <ThoughtTime part={part()} active={props.active} />}</If>
        </Line>
        <If when={documents() && !several() ? step(0) : undefined}>{(part) => <If when={reason(part())}>{(text) => <Note text={text()} />}</If>}</If>
        <If when={open()}>
          <If when={several()} else={<>
            <If when={page(0)}>{(part) => <PageDetails part={part()} onText={props.onText} />}</If>
            <If when={documents() ? undefined : step(0)}>{(part) => <StepDetails part={part()} />}</If>
            <If when={thought(0)}>{(part) => <ThoughtText part={part()} active={isLast(0)} lost={props.lost} />}</If>
          </>}>
            <Unfold class="gap-2 pl-5">
              <Each of={props.steps.map(({ index }) => index)}>
                {(index, place) => <>
                  <If when={page(place())}>{(part) => <View class="gap-2">
                    <Line label={stepLabel(part(), isLast(place()))} accessibilityLabel={pageDescription(part())} icon="link" active={isLast(place())} opens={pageSent(part())} open={props.isOpen(index())} onToggle={() => props.onToggle(index())} />
                    <If when={props.isOpen(index()) && pageSent(part())}><PageDetails part={part()} onText={props.onText} /></If>
                  </View>}</If>
                  <If when={documents() ? step(place()) : undefined}>{(part) => <View><Line label={stepLabel(part(), isLast(place()))} icon="document" active={isLast(place())} opens={Boolean(documentId(part()) && props.onDocument)} onToggle={() => openDocument(part())} /><If when={reason(part())}>{(text) => <Note text={text()} />}</If></View>}</If>
                  <If when={documents() ? undefined : step(place())}>{(part) => <ComputerStep part={part()} active={isLast(place()) && part().state === "input-available"} open={props.isOpen(index())} onToggle={() => props.onToggle(index())} />}</If>
                  <If when={thought(place())}>{(part) => (
                    <View class="gap-2">
                      <Line label={thoughtLabel(part(), isLast(place()))} icon="thought" active={isLast(place())} open={props.isOpen(index())} onToggle={() => props.onToggle(index())}><ThoughtTime part={part()} active={isLast(place())} /></Line>
                      <If when={props.isOpen(index())}><ThoughtText part={part()} active={isLast(place())} lost={props.lost} /></If>
                    </View>
                  )}</If>
                </>}
              </Each>
            </Unfold>
          </If>
        </If>
      </View>
    </If>
  );
}

/** One piece of a reply, at its place. Kinds without a look of their own are left out. */
function Part(props: { part?: MessagePart; /** A step of a research that broke off. */ broken: boolean; sources: readonly Source[]; active: boolean; /** Whether the reply ended by itself. */ complete: boolean; /** Is told whether its words are still coming to the page. */ onFlow?: (flows: boolean) => void; /** Whether it begins in front of the reader. */ fresh: boolean; /** Whether its stream is lost for now. */ lost: boolean; open: boolean; onToggle: () => void; folds?: CodeFolds; saveFile?: SaveFile; found?: Found; instead?: (code: string) => (() => JSX.Element) | undefined }) {
  const text = () => props.part?.type === "text" ? props.part.text : undefined;
  const search = () => props.part?.type === "search" ? props.part : undefined;
  const plan = () => props.part?.type === "step" ? props.part : undefined;
  const smooth = smoothText({ text: () => text() ?? "", live: () => props.active, fresh: untracked(() => props.fresh), lost: () => props.lost, complete: () => props.complete && Boolean(props.onFlow) });
  effect(() => props.onFlow?.(smooth.flowing()));
  const step = () => props.part?.type === "tool" ? props.part : undefined;
  const attached = () => props.part?.type === "image" || props.part?.type === "file" ? props.part : undefined;
  const line = () => <>
    <If when={attached()}>{(part) => <AttachedInReply attachment={part()} />}</If>
    <If when={search()}>{(part) => <WebSearch part={part()} active={props.active} open={props.open} onToggle={props.onToggle} />}</If>
    <If when={plan()}>{(part) => <ResearchStep part={part()} broken={props.broken} open={props.open} onToggle={props.onToggle} />}</If>
    <If when={props.part?.type === "steer" ? props.part : undefined}>{(part) => <Text class="text-sm text-muted-foreground">{t("research.added", { text: part().text })}</Text>}</If>
    <If when={step()}>{(part) => <ComputerStep part={part()} active={props.active && part().state === "input-available"} open={props.open} onToggle={props.onToggle} />}</If>
  </>;
  return (
    <If when={text()} else={line()}>{(value) => <Markdown text={props.found ? value() : smooth.text()} sources={props.sources} streaming={smooth.flowing()} soft={smooth.soft()} folds={props.folds} saveFile={props.saveFile} found={props.found} instead={props.instead} />}</If>
  );
}

function Note(props: { text: string }) {
  return <Text class="text-xs text-muted-foreground">{props.text}</Text>;
}

/** From so many seconds on it says how long it has been thinking. */
const LONG_THOUGHT = 10;

const thoughtLabel = ({ ms }: ReasoningPart, active: boolean) => active ? t("message.thinking") : ms ? t("message.thought", { seconds: Math.max(1, Math.round(ms / 1000)) }) : t("message.thoughts");

/** How long it has been thinking, once that is long. */
function ThoughtTime(props: { part: ReasoningPart; active: boolean }) {
  const seconds = signal(0);
  /** Stays the same while new thoughts come. */
  const active = computed(() => props.active);
  effect(() => {
    if (!active()) return seconds.set(0);
    const began = performance.now() - untracked(() => props.part.ms);
    const timer = setInterval(() => {
      const passed = Math.round((performance.now() - began) / 1000);
      if (passed >= LONG_THOUGHT) seconds.set(passed);
    }, 1000);
    return () => clearInterval(timer);
  });
  // For the eye alone: read out, it would interrupt each second. Last in its line, so that it moves nothing.
  return <If when={seconds()}>{(passed) => <Unfold><Text accessibilityElementsHidden class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{t("message.seconds", { seconds: passed() })}</Text></Unfold>}</If>;
}

function ThoughtText(props: { part: ReasoningPart; active: boolean; lost: boolean }) {
  const smooth = smoothText({ text: () => props.part.text, live: () => props.active, fresh: false, lost: () => props.lost, complete: () => false });
  return <Unfold class="rounded-(--radius-group) bg-muted px-4 py-3"><Text class="select-text text-sm leading-normal text-muted-foreground">{smooth.text()}</Text></Unfold>;
}
