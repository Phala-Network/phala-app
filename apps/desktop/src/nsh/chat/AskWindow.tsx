// A small window that takes a question from anywhere on the desktop and shows the answer, in a chat of its own.
import { cleanup, computed, effect, type InputRef, type JSX, Scroll, signal, Text, untracked, View } from "nsh";
import { currentWindow, GlobalShortcut, type MenuItem, Window } from "nsh/desktop";
import { Button, IconButton, icons, WRITING } from "../ui";
import { announceReply } from "./announce-reply";
import { type Dictated, withSpoken } from "./dictation";
import { DictateButton, DictationBar } from "./DictationBar";
import { askKeys, choosing, refused as keysRefused } from "./ask-keys";
import { AskSetting } from "./AskSetting";
import { activePath, textOf } from "./engine/tree";
import { t } from "./i18n";
import { MessageInput } from "./MessageInput";
import { createUnfolded, makingRoom, Reply } from "./Messages";
import { modelName } from "./models";
import type { ChatStore } from "./store";

const ID = "ask";
const FIELD = Symbol(ID);

interface Page {
  store: ChatStore;
  sample?: string;
  /** Opens a chat on the page. */
  open: (chat: string) => void;
  /** Whether the service would refuse a question now, which the page explains. */
  refuses: () => boolean;
}
/** The chat page there is. */
let page: Page | undefined;
/** Stays while the window is closed, until it is asked or its account goes. */
const question = signal("");

/** What the chat's page and its settings do for the window. A platform without one leaves it out of `ChatHost`. */
export interface AskWindow {
  /** Answers questions while the page that calls this is there. */
  take: (asked: Page) => void;
  Setting: () => JSX.Element;
}
export const askWindow: AskWindow = { take: takeQuestions, Setting: AskSetting };

function takeQuestions(asked: Page) {
  page = asked;
  cleanup(() => {
    if (page !== asked) return;
    page = undefined;
    question.set("");
    Window.get(ID)?.close();
  });
}

/** Listens to the keys that were chosen, and returns the tray's entry. `show` brings the chat's page to the front. */
export function askEntry(show: () => void): () => MenuItem {
  const open = () => {
    const asked = page;
    if (!asked) return show();
    Window.open(() => <Ask {...asked} show={show} />, {
      id: ID, kind: "popup", title: t("ask.title"), defaultSize: { width: 664, height: 80 }, sizeToContent: "height", defaultPosition: "center",
      transparent: true, closeOnEscape: true, closeOnBlur: true,
    }).focus();
  };
  void askKeys.restore();
  effect(() => {
    const keys = askKeys.value();
    if (!keys || choosing()) return;
    let wanted = true;
    const settle = (taken: boolean) => { if (wanted) keysRefused.set(!taken); };
    GlobalShortcut.register(keys, () => { const shown = Window.get(ID); if (shown) shown.close(); else open(); }).then(settle, () => settle(false));
    return () => {
      wanted = false;
      GlobalShortcut.unregister(keys);
      keysRefused.set(false);
    };
  });
  return () => ({ label: t("ask.title"), onSelect: open });
}

function Ask(props: Page & { show: () => void }) {
  const { store } = props;
  const win = currentWindow();
  store.watch();
  /** The chat this window asks in, from its first question on. */
  const chat = signal<string | undefined>(undefined);
  /** Not there any more once it is deleted: then the next question starts another. */
  const conversation = computed(() => store.conversations().find(({ id }) => id === chat()));
  const messages = computed(() => { const asked = conversation(); return asked ? activePath(asked) : []; });
  const reply = computed(() => { const last = messages().at(-1); return last?.role === "assistant" ? last : undefined; });
  const asked = () => { const last = messages().at(-2); return last && textOf(last); };
  const writing = () => reply()?.status === "streaming";
  const unfolded = createUnfolded();
  let field: InputRef | undefined;
  const refused = signal<"ask.notSent" | "dictation.empty" | "dictation.unproven" | "dictation.full" | undefined>(undefined);
  const open = signal(true);
  cleanup(() => open.set(false));
  const send = () => {
    const text = question().trim();
    if (!text || writing()) return;
    const id = store.ask(text, conversation());
    refused.set(id ? undefined : "ask.notSent");
    if (!id) return;
    question.set("");
    // As in the list of what is remembered: the word an input method is composing would stay in the field.
    field?.commitComposition();
    chat.set(id);
  };
  const dictation = () => store.dictations.of((field) => field === FIELD);
  const land = ({ text, proven, send: wanted, full }: Dictated) => {
    if (!text) return refused.set("dictation.empty");
    question.set(withSpoken(question(), text));
    if (!proven) refused.set("dictation.unproven");
    else if (full) refused.set("dictation.full");
    else if (wanted && props.refuses()) refused.set("ask.notSent");
    else if (wanted) send();
  };
  const dictate = () => {
    refused.set(undefined);
    // The microphone would hear it.
    store.aloud.stop();
    void store.dictations.start(FIELD, land);
  };
  // Escape discards the recording first, and the system's question about the microphone takes the focus.
  effect(() => { const quiet = !dictation(); win.set({ closeOnEscape: quiet, closeOnBlur: quiet && !conversation() }); });
  cleanup(() => untracked(() => dictation()?.leave()));
  announceReply(() => ID, reply);
  // It was read here.
  effect(() => { const read = conversation(); if (read?.unread) untracked(() => store.engine.markRead(read.id)); });
  const openPage = () => {
    const id = conversation()?.id;
    win.close();
    if (id) props.open(id);
    props.show();
  };
  return (
    // Clear room around it: Linux has the window manager place windows, some of them in a corner.
    <View class="p-3"><View class={`rounded-(--radius-composer) ${WRITING} p-1.5`}>
      <If when={!dictation()} else={<View class="min-h-[42px] justify-center"><DictationBar dictation={dictation()!} sends={!writing()} /></View>}>
      <View class="flex-row items-end gap-1">
        <View class="min-w-0 flex-1">
          <MessageInput ref={(input) => { field = input; }} autoFocus label={t(conversation() ? "ask.more" : "ask.title")} value={question()} onChange={(text) => { question.set(text); refused.set(undefined); }} onSubmit={send} />
        </View>
        <DictateButton dictations={store.dictations} onPress={dictate} />
        <If when={writing()} else={<IconButton primary label={t("composer.send")} icon={icons.arrowUp} disabled={!question().trim()} onPress={send} />}>
          <IconButton primary label={t("composer.stop")} icon={icons.stop} disabled={reply()?.run.state === "cancelling"} onPress={() => store.engine.stop(chat())} />
        </If>
      </View>
      </If>
      <If when={refused()}>{(reason) => (
        <View class="flex-row items-center gap-2 px-3 pb-1.5 pt-1">
          <Text role="alert" class="min-w-0 flex-1 text-sm text-destructive">{t(reason())}</Text>
          <If when={reason() === "ask.notSent"}><Button size="xs" label={t("ask.open")} onPress={openPage} /></If>
        </View>
      )}</If>
      <If when={reply()}>
        {(answer) => (
          <View role="region" accessibilityLabel={t("ask.answer")} class="mt-1.5 border-t border-border">
            <Scroll class="max-h-96" contentClass="gap-2 px-3 py-3">
              <Text class="select-text line-clamp-3 text-sm leading-5 text-muted-foreground">{asked()}</Text>
              <Reply message={answer()} version={{ index: 1, count: 1 }} asked last modelName={modelName(store.models(), answer().model)} temporary={false} sample={props.sample} saveFile={store.saveFile}
                reconnecting={store.reconnecting().includes(answer().id)} makingRoom={makingRoom(conversation())} onProof={openPage}
                aloud={store.aloud} shown={(id) => open() && reply()?.id === id} unfolded={unfolded} />
            </Scroll>
            <View class="flex-row justify-end px-1.5 pt-1.5"><Button label={t("ask.open")} onPress={openPage} /></View>
          </View>
        )}
      </If>
    </View></View>
  );
}
