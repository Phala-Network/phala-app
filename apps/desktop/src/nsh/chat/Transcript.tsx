import { announce, batch, type Bounds, cleanup, computed, createMotion, effect, keymap, List, Overlay, platform, reduceMotion, signal, untracked, View, type ListRef } from "nsh";
import { Button, IconButton, icons, isMobileApp, isPhone, SWAP, Unfold } from "../ui";
import { compactionBelow } from "./engine/compaction";
import { textOf, versionsOf } from "./engine/tree";
import type { AssistantMessage, ChatModel, Conversation, Message, UserMessage } from "./engine/types";
import { countText, t } from "./i18n";
import { Remembered } from "./MemorySheet";
import { createUnfolded, DeletedMessage, type Edits, makingRoom, type MessageActions, Reply, SentMessage, type Version } from "./Messages";
import { type Found, findMatches, lineIn, type Sought } from "./find";
import { FindBar, type FindField } from "./FindBar";
import { modelName } from "./models";
import { filesOf } from "./preview/FileCards";
import type { ReadAloud } from "./read-aloud";
import type { SaveFile } from "./save-file";
import { onBeats } from "./smooth-text";
import { QUOTE_KEYS } from "./shortcuts";
import { Summary } from "./Summary";

/** How close to the end still counts as reading the newest text. */
const FOLLOW = 40;
/** How close to it a reader who scrolls down has come to it: it moves on meanwhile. The measure of use-stick-to-bottom. */
const ARRIVED = 70;
/** While a reply is written: from how far away the button to the end shows, and how close to it it goes again. */
const FAR = 200;
const NEAR = 60;
/**
 * For a sent message during a search. It keeps the view with the marks also while nothing in it matches:
 * NSH 0.12 stops the whole page when a view goes in the frame after its `revealRange`, as it did for
 * fast typing. To be deleted once NSH allows that.
 */
const NOTHING_FOUND: Found = { ranges: [] };
/** How quickly the page goes after the end: most of the way in this many ms. */
const GLIDE = 80;
/** The longest that the way to a message takes. */
const OWN_MOVE = 600;
/** And that the list takes to tell of a move. */
const HEARD = 200;
/** The keys that scroll back. */
const BACK = ["pageup", "home", "up", "shift+space"];
/** The room above and below the messages, `py-6`. */
const PADDING = 24;
/** How much of a question that is cropped rests in view: the measure of assistant-ui (MIT). */
const TALL_SHOWN = 96;

/** A chat with more messages than this fills any page. */
const SHORT = 12;

/** The message at the top of each conversation the reader left before its end, and how far into it. Kept while the app runs. */
export type Places = Map<string, { messageId: string; offset: number }>;

/**
 * One conversation. Mount a new one for another conversation, so it opens at its end.
 *
 * A new reply starts with its question at the top and grows below it, and the page stays where it is, as
 * in ChatGPT and Gemini: an answer is read from its beginning, and comes faster than that. Who goes to its
 * end, by the button or by scrolling, goes on with the text, until they scroll back, mark something or open a
 * block. Those rules are of use-stick-to-bottom (MIT) and assistant-ui (MIT).
 */
export function Transcript(props: {
  conversation: Conversation;
  /** The path of the conversation that is shown. */
  messages: readonly Message[];
  /** Replies whose stream is lost for now. */
  reconnecting: readonly string[];
  models: readonly ChatModel[];
  sample?: string;
  saveFile?: SaveFile;
  aloud: ReadAloud;
  /** Whether this chat is open and shows the message with this id. */
  shown: (id: string) => boolean;
  places: Places;
  edits: Edits;
  actions: MessageActions;
  /** Found by the search through all chats, and not shown yet. */
  sought?: Sought;
  onSought: () => void;
  /** Whether this question was queued and went out by itself. */
  wentAlone: (question: string) => boolean;
  /** Hands out what opens the search in this chat. */
  onFind: (find: () => void) => void;
  /** The search was closed. */
  onFindEnd: () => void;
  /** Hands out what edits the last message that was sent. Cancelled, `back` takes the focus. */
  onEditLast: (edit: (back: () => void) => void) => void;
}) {
  let list: ListRef | undefined;
  /** Until when the page moves by itself. What it does then says nothing about the reader. */
  let ownUntil = performance.now() + OWN_MOVE;
  const goToRow: ListRef["scrollToIndex"] = (to) => {
    ownUntil = performance.now() + OWN_MOVE;
    list?.scrollToIndex(to);
  };
  const writing = () => { const reply = props.messages.at(-1); return reply?.role === "assistant" && reply.status === "streaming"; };
  const { places, conversation: { id: conversationId } } = props;
  /**
   * NSH opens at the end with as many rows as it estimates would fill the page, and puts older ones behind them in
   * the document. Most replies are far higher than 160, so a long chat needs few. One that fits on the page is
   * drawn in one go: Firefox and Safari would go through it with Tab in the order of the document.
   */
  const estimate = props.messages.length > SHORT ? 600 : 160;
  /** The first question of a chat takes the place of the start page, which would be a hard cut. */
  const begins = createMotion(untracked(() => props.messages.length === 1 || (props.messages.length === 2 && writing())) ? { enter: SWAP } : {});
  // Read now, as opening at the end already counts as scrolling.
  const place = places.get(conversationId);
  const offset = signal(0);
  const contentHeight = signal(0);
  const toEnd = () => contentHeight() - unused() - offset() - height();
  const atEnd = () => toEnd() <= FOLLOW;
  const following = signal(false);
  /** The height of everything when the page last moved. */
  let scrolled = 0;
  const height = signal(0);
  /** The heights of the messages laid out so far, without the room kept below the last one. */
  const heights = signal<Readonly<Record<string, number>>>({});
  /** The question that rests at the top while it and its reply are the last messages. */
  const resting = signal<string | undefined>(undefined);
  /** A question over half the page rests with only its last lines in view, so that its reply has room. */
  const tall = (question: number) => question > height() / 2;
  /** How much of it is in view, above its reply. */
  const shown = computed(() => {
    const question = heights()[resting() ?? ""] ?? 0;
    return tall(question) ? Math.min(question, TALL_SHOWN) : question;
  });
  /** The least height of the last reply, so that its question can rest at the top. */
  const room = computed(() => resting() && props.messages.at(-1)?.parentId === resting() ? Math.max(0, height() - shown() - PADDING) : 0);
  /** How much of that is empty: nothing to go to. */
  const unused = () => Math.max(0, room() - (heights()[props.messages.at(-1)?.id ?? ""] ?? 0));
  /** A question that the reader has not seen yet is at the end. */
  const below = signal(false);
  /** Whether the reader has gone anywhere or opened something since the last question. */
  let touched = false;
  let last: string | undefined;
  effect(() => {
    const reply = props.messages.at(-1);
    if (reply?.id === last) return;
    last = reply?.id;
    const asked = reply?.role === "assistant" && reply.status === "streaming" && reply.parentId;
    if (!asked) return;
    const opening = untracked(height) === 0;
    // Nobody asked for the page to move now, and the end of the reply before is still to be read.
    const unread = untracked(() => !atEnd() && props.wentAlone(asked));
    resting.set(asked);
    touched = false;
    following.set(false);
    below.set(unread);
    if (unread || (opening && place)) return;
    // Two frames later the new rows have their room.
    requestAnimationFrame(() => requestAnimationFrame(() => rest(!opening)));
  });
  /** Where the page rested when the last reply ended. */
  let rested: { id: string; offset: number } | undefined;
  // The files are what the reader asked for: at the end of a reply the page goes on until they show. Only the question
  // leaves it for that, and the page stays where even that is not enough, as the answer is read from its beginning.
  effect(() => {
    const reply = props.messages.at(-1);
    contentHeight();
    height();
    if (reply?.role !== "assistant" || reply.status === "streaming" || reply.parentId !== resting() || !filesOf(reply).length) return;
    untracked(() => {
      if (rested?.id !== reply.id) rested = { id: reply.id, offset: offset() };
      const end = offset() + toEnd();
      if (touched || following() || toEnd() <= 0 || end > rested.offset + shown()) return;
      ownUntil = performance.now() + OWN_MOVE;
      list?.scrollToOffset({ offset: end, animated: !reduceMotion() });
    });
  });
  const rest = (animated = true) => untracked(() => goToRow({
    index: props.messages.length - 1 - (heights()[resting()!] ? 0 : 1), viewOffset: shown(), animated: animated && !reduceMotion(),
  }));
  const measure = (id: string, size: number) => {
    const first = !heights()[id];
    heights.update((all) => ({ ...all, [id]: size }));
    // It was out of view until now, so the way there did not count with its size.
    if (first && id === resting() && tall(size)) rest();
  };
  // Who had scrolled away from the end finds the same lines again.
  const keepPlace = async () => {
    const at = await list?.measureScrollPosition();
    const message = at && props.messages[at.index];
    if (!message || untracked(atEnd)) places.delete(conversationId);
    else places.set(conversationId, { messageId: message.id, offset: at.offset });
  };
  requestAnimationFrame(() => {
    const index = props.messages.findIndex(({ id }) => id === place?.messageId);
    if (place && index >= 0) goToRow({ index, viewOffset: -place.offset, animated: false });
  });
  // An edit that never arrived may be far from the end. It is known only once the device's notes are read.
  let brought = Boolean(place);
  effect(() => {
    const index = brought ? -1 : props.messages.findIndex(({ id }) => props.edits.returned(id));
    if (index < 0) return;
    brought = true;
    untracked(() => announce(countText("queue.closed", 1)));
    requestAnimationFrame(() => goToRow({ index, viewOffset: PADDING, animated: false }));
  });
  /**
   * NSH follows the end in one step for each new line. This goes there evenly, as
   * use-stick-to-bottom (MIT) does, and lets go while a finger holds the page.
   */
  let held = false;
  let gliding = false;
  let gone = 0;
  /** Where the step before it went. */
  let came = 0;
  let then = 0;
  // Together with the text that moves the end, so that a frame has one layout for both.
  const glide = onBeats((now) => untracked(() => {
    gliding = false;
    if (!following() || held) return false;
    const end = Math.max(0, contentHeight() - height());
    const gap = end - gone;
    came = gone;
    gone = gap < 1 || reduceMotion() ? end : gone + gap * (1 - Math.exp((then - now) / GLIDE));
    then = now;
    list?.scrollToOffset({ offset: gone, animated: false });
    gliding = gone !== end;
    return gliding;
  }));
  const follow = () => {
    if (gliding || !untracked(following)) return;
    gone = came = untracked(offset);
    then = performance.now();
    gliding = true;
    glide.start();
  };
  effect(() => {
    // What moves the end.
    contentHeight();
    height();
    if (following()) follow();
  });
  // The last steps of the glide are heard of only after it.
  effect(() => { if (!following()) ownUntil = Math.max(ownUntil, performance.now() + HEARD); });
  // After a click into the text they scroll the page without a focus on it.
  effect(() => { if (following()) for (const key of BACK) keymap.bind(key, () => following.set(false), { when: "notEditing", passThrough: true }); });
  const hold = () => { held = true; };
  const release = () => { held = false; follow(); };
  cleanup(glide.stop);
  let far = false;
  const away = computed(() => far = toEnd() > (!writing() || below() ? FOLLOW : far ? NEAR : FAR));

  /** What can be done with a plan or a research here. */
  const researchOf = (message: AssistantMessage) => {
    const { research } = props.actions;
    return {
      chat: props.conversation, steer: research && ((said: { text?: string; finish?: boolean }) => research.steer(message, said)),
      offer: research && (() => research.offer(message.id, message.model)),
    };
  };

  const moving = signal(false);
  let still: ReturnType<typeof setTimeout> | undefined;
  const noteMove = () => {
    moving.set(true);
    clearTimeout(still);
    still = setTimeout(() => moving.set(false), 150);
  };
  cleanup(() => clearTimeout(still));
  // List cells are reused, so a row's own state is kept here, by message and part.
  const unfolded = createUnfolded();
  /** What opens stays where it is: its end is not what the reader wants to see. */
  const unfold = (id: string, part?: number) => {
    if (!unfolded.has(id, part)) following.set(false);
    touched = true;
    unfolded.toggle(id, part);
  };
  const openCode = signal<ReadonlySet<string>>(new Set());
  /** Replies seen while they were written. */
  const written = new Set<string>();
  /** The line of some code that the search has gone to. */
  const foundLine = (id: string, code: string) => {
    const here = match();
    const message = here?.messageId === id && props.messages.find((each) => each.id === id);
    return message ? lineIn(code, here!, message) : undefined;
  };
  const foldsOf = ({ id, status }: AssistantMessage) => {
    return status === "streaming" || written.has(id) ? undefined : {
      moving,
      isOpen: (code: string) => openCode().has(`${id} ${code}`),
      found: (code: string) => foundLine(id, code),
      toggle: (code: string) => openCode.update((open) => {
        const next = new Set(open);
        if (!next.delete(`${id} ${code}`)) {
          next.add(`${id} ${code}`);
          following.set(false);
        }
        return next;
      }),
    };
  };

  const query = signal<string>("");
  const finding = signal(false);
  /** The bar takes the focus, and with it brings up a phone's keyboard, only for who wants to type in it. */
  const typing = signal(true);
  const matches = computed(() => finding() ? findMatches(props.messages, query()) : []);
  const at = signal(0);
  const match = () => matches()[at()];
  let findField: FindField | undefined;
  props.onFind(() => {
    if (finding()) return findField?.focus();
    typing.set(true);
    finding.set(true);
  });
  const goTo = (place: number) => {
    at.set(place);
    const id = match()?.messageId;
    if (!id) return;
    following.set(false);
    // The text itself brings the match into view once its row is there.
    goToRow({ index: props.messages.findIndex((message) => message.id === id), viewOffset: PADDING, animated: false });
  };
  effect(() => {
    const { sought } = props;
    const message = sought?.conversation === conversationId && props.messages.find(({ id }) => id === sought.messageId);
    if (!sought || !message) return;
    untracked(() => {
      props.onSought();
      brought = true;
      following.set(false);
      // That search takes the words of a message in any order, this one only as they stand.
      const text = [sought.query, sought.query.trim().split(/\s+/)[0]!].find((words) => findMatches([message], words).length);
      batch(() => { typing.set(false); query.set(text ?? ""); finding.set(Boolean(text)); });
      requestAnimationFrame(() => {
        if (text) goTo(matches().findIndex(({ messageId }) => messageId === message.id));
        else goToRow({ index: props.messages.indexOf(message), viewOffset: PADDING, animated: false });
      });
    });
  });
  // Left before the row was there: it does not take the focus when this chat is opened again.
  cleanup(() => props.edits.entered.set(undefined));
  props.onEditLast((back) => {
    const index = props.messages.findLastIndex(({ role, erased }) => role === "user" && !erased);
    const message = props.messages[index];
    if (message?.role !== "user" || props.actions.busy() || !props.actions.ready()) return;
    if (isPhone) return props.actions.edit(message);
    following.set(false);
    goToRow({ index, viewOffset: PADDING, animated: false });
    props.edits.begin(message.id, textOf(message), back);
  });
  const find = async (text: string) => {
    query.set(text);
    // As a browser does, from what is in view.
    const top = (await list?.measureScrollPosition())?.index ?? 0;
    if (query() !== text) return;
    const seen = new Set(props.messages.slice(top).map(({ id }) => id));
    goTo(Math.max(0, matches().findIndex(({ messageId }) => seen.has(messageId))));
  };
  const foundIn = computed(() => {
    const found = new Map<string, Found>();
    matches().forEach(({ messageId, place, range }, index) => {
      const key = `${messageId} ${place}`;
      const here: Found = found.get(key) ?? { ranges: [] };
      if (index === at()) here.current = here.ranges.length;
      here.ranges.push(range);
      found.set(key, here);
    });
    return found;
  });


  /** What the user marked, wherever in the messages. */
  const selection = signal("");
  /** What the bar would quote, and where. It keeps the text, as some browsers drop the selection once the bar is pressed. */
  const marked = signal<{ text: string; bounds: Bounds } | undefined>(undefined);
  const quote = () => {
    const text = selection() || marked()?.text;
    selection.set("");
    marked.set(undefined);
    if (text) props.actions.quote?.(text);
  };
  effect(() => { if (selection() && props.actions.quote) keymap.bind(QUOTE_KEYS, quote, { when: "always" }); });

  const version = (message: Message): Version => {
    const versions = versionsOf(props.conversation, message);
    return { index: versions.findIndex(({ id }) => id === message.id) + 1, count: versions.length };
  };

  return (
    <View class="min-h-0 flex-1">
      <If when={finding()}>
        <FindBar autoFocus={typing()} query={query()} onChange={(text) => void find(text)} index={matches().length ? at() + 1 : 0} count={matches().length}
          onStep={(step) => { const { length } = matches(); if (length) goTo((at() + step + length) % length); }}
          onField={(field) => { findField = field; }} onClose={() => { finding.set(false); query.set(""); props.onFindEnd(); }} />
      </If>
      <View selectable class="min-h-0 flex-1" style={begins.style} contextMenu={platform.os === "android" ? undefined : [{ role: "copy" }, { role: "selectAll" }, ...props.actions.quote ? [{ label: t("message.quote"), onSelect: quote }] : []]} onSelectionChange={(event) => {
        const text = event.text.trim();
        selection.set(text);
        if (text) following.set(false);
        if (text) marked.set(!event.dragging && event.pageBounds ? { text, bounds: event.pageBounds } : undefined);
      }}>
        <List
          ref={list}
          each={props.messages}
          keyExtractor={(message) => message.id}
          estimatedItemSize={estimate}
          initialScrollAtEnd
          keyboardDismissMode="interactive"
          // The next step of the glide would end the reader's own scrolling before it shows in the position, and the end of a growing reply would have moved on.
          scrollEventThrottle={writing() || following() ? 0 : 100}
          onWheel={({ delta }) => { if (delta.y < 0) following.set(false); }}
          onScrollDragStart={hold}
          onScrollDragEnd={release}
          onLayout={({ bounds }) => height.set(bounds.size.height)}
          onContentSizeChange={({ size }) => contentHeight.set(size.height)}
          onScroll={({ offset: { y } }) => {
            const moved = y - offset();
            const shorter = contentHeight() < scrolled;
            scrolled = contentHeight();
            offset.set(y);
            // Steps of the glide are heard of a little later, when the reader may be further on.
            const glided = y >= Math.min(came, gone) - 1 && y <= Math.max(came, gone) + 1;
            // Growing text moves the page neither up nor down, so that was the reader. What got shorter pulls it up.
            if (!glided && moved < -1 && !shorter) following.set(false);
            // Below a reply that leaves room there is no end to go to.
            if (moved > 1 && toEnd() <= ARRIVED && writing() && !unused() && !finding() && performance.now() > ownUntil) following.set(true);
            if (performance.now() > ownUntil) touched = true;
            noteMove();
            if (following()) places.delete(conversationId);
            else void keepPlace();
            marked.set(undefined);
          }}
          accessibilityLabel={t("message.list")}
          testID="transcript"
          class="flex-1"
          contentClass="py-6" fadingEdgeLength={isMobileApp ? undefined : 20}
        >
          {(message) => {
            const role = computed(() => message().role);
            // Its code may come to the screen only after its end.
            effect(() => { if ((message() as AssistantMessage).status === "streaming") written.add(message().id); });
            return (
              <View class="w-full max-w-[768px] self-center px-4 sm:px-5"
                style={{ minHeight: props.messages.at(-1)?.id === message().id && room() || undefined }}>
                <View onLayout={({ bounds }) => measure(message().id, bounds.size.height)} classList={{ "mt-6": role() === "user" && props.messages[0]?.id !== message().id }}>
                <If when={!message().erased} else={<DeletedMessage message={message()} version={version(message())} actions={props.actions} />}>
                  <If when={role() === "user"} else={
                    <Reply
                      message={message() as AssistantMessage}
                      version={version(message())}
                      asked={!props.messages.find(({ id }) => id === message().parentId)?.erased}
                      makingRoom={makingRoom(props.conversation)}
                      last={props.messages.at(-1)?.id === message().id}
                      reconnecting={props.reconnecting.includes(message().id)}
                      modelName={modelName(props.models, (message() as AssistantMessage).model, props.conversation.names)}
                      temporary={Boolean(props.conversation.temporary)}
                      sample={props.sample}
                      saveFile={props.saveFile}
                      research={researchOf(message() as AssistantMessage)}
                      aloud={props.aloud}
                      shown={props.shown}
                      unfolded={{ has: unfolded.has, toggle: unfold }}
                      folds={foldsOf(message() as AssistantMessage)}
                      searched={(code) => foundLine(message().id, code) !== undefined}
                      found={(index) => foundIn().get(`${message().id} ${index}`)}
                      actions={props.actions}
                    />
                  }>
                    <SentMessage message={message() as UserMessage} version={version(message())} found={(index) => foundIn().get(`${message().id} ${index}`) ?? (finding() ? NOTHING_FOUND : undefined)} edits={props.edits} actions={props.actions} />
                  </If>
                </If>
                <If when={role() === "assistant" && !message().erased ? message().parentId : undefined}>
                  {(question) => <Remembered texts={props.actions.remembered(question())} onOpen={props.actions.openMemory} />}
                </If>
                <If when={compactionBelow(props.conversation, message().id)}>
                  {(compaction) => (
                    <Summary compaction={compaction()} modelName={modelName(props.models, compaction().model, props.conversation.names)} sample={props.sample} saveFile={props.saveFile}
                      open={unfolded.has(compaction().id)} onToggle={() => unfold(compaction().id)} />
                  )}
                </If>
                </View>
              </View>
            );
          }}
        </List>
      </View>
      <If when={isMobileApp || !props.actions.quote ? undefined : marked()}>
        {(passage) => (
          <Overlay anchor={passage().bounds} placement={platform.desktop ? "top" : "bottom"} offset={6} margin={8} onPressOutside={() => marked.set(undefined)} onCancel={() => marked.set(undefined)}>
            <Button size="sm" label={t("message.quote")} icon={icons.textQuote} onPress={quote} />
          </Overlay>
        )}
      </If>
      <If when={away()}>
        <View class="absolute bottom-3 left-0 right-0 flex-row justify-center" style={{ pointerEvents: "box-none" }}><Unfold class="flex-row gap-2">
          {/* The one below the reply may be out of view. */}
          <If when={props.aloud.isReadingIn(props.messages)}><IconButton label={t("aloud.stop")} icon={icons.stop} onPress={props.aloud.stop} /></If>
          <If when={!following()}><IconButton label={t("message.latest")} icon={icons.arrowDown} onPress={() => following.set(true)} /></If>
        </Unfold></View>
      </If>
    </View>
  );
}
