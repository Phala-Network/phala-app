// A small window that takes a question from anywhere on the desktop and shows the answer, in a chat of its own.
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { currentWindow, GlobalShortcut, type MenuItem, Window } from "nsh/desktop";
import { Button, IconButton, icons } from "../ui";
import { announceReply } from "./announce-reply";
import { askKeys, choosing } from "./ask-keys";
import { activePath, textOf } from "./engine/tree";
import { t } from "./i18n";
import { MessageInput } from "./MessageInput";
import { makingRoom, modelName, Reply } from "./Messages";
import type { ChatStore } from "./store";

const ID = "ask";

interface Page {
  store: ChatStore;
  sample?: string;
  /** Opens a chat on the page. */
  open: (chat: string) => void;
}
/** The chat page there is. */
let page: Page | undefined;
/** Stays while the window is closed, until it is asked or its account goes. */
const question = signal("");
/** Whether the app can be asked from anywhere, and whether the system refused the keys. */
const offer = signal<"offered" | "refused" | undefined>(undefined);
export const askOffer = () => offer();

/** Answers questions while the page that calls this is there. */
export function takeQuestions(asked: Page) {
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
    Window.open(() => <AskWindow {...asked} show={show} />, {
      id: ID, kind: "popup", title: t("ask.title"), defaultSize: { width: 664, height: 80 }, sizeToContent: "height", defaultPosition: "center",
      transparent: true, closeOnEscape: true, closeOnBlur: true,
    }).focus();
  };
  offer.set("offered");
  effect(() => {
    const keys = askKeys.value();
    if (!keys || choosing()) return;
    let wanted = true;
    const settle = (taken: boolean) => { if (wanted) offer.set(taken ? "offered" : "refused"); };
    GlobalShortcut.register(keys, () => { const shown = Window.get(ID); if (shown) shown.close(); else open(); }).then(settle, () => settle(false));
    return () => {
      wanted = false;
      GlobalShortcut.unregister(keys);
      offer.set("offered");
    };
  });
  return () => ({ label: t("ask.title"), onSelect: open });
}

function AskWindow(props: Page & { show: () => void }) {
  const { store } = props;
  const win = currentWindow();
  /** The chat this window asks in, from its first question on. */
  const chat = signal<string | undefined>(undefined);
  /** Not there any more once it is deleted: then the next question starts another. */
  const conversation = computed(() => store.conversations().find(({ id }) => id === chat()));
  const messages = computed(() => { const asked = conversation(); return asked ? activePath(asked) : []; });
  const reply = computed(() => { const last = messages().at(-1); return last?.role === "assistant" ? last : undefined; });
  const asked = () => { const last = messages().at(-2); return last && textOf(last); };
  const writing = () => reply()?.status === "streaming";
  /** The thoughts and searches that are unfolded. */
  const opened = signal<Readonly<Record<string, boolean>>>({});
  const refused = signal(false);
  const open = signal(true);
  cleanup(() => open.set(false));
  const send = () => {
    const text = question().trim();
    if (!text || writing()) return;
    const id = store.ask(text, conversation());
    refused.set(!id);
    if (!id) return;
    question.set("");
    chat.set(id);
    // The answer stays while its reader works in another window.
    win.set({ closeOnBlur: false });
  };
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
    <View class="p-3"><View class="rounded-3xl border border-input bg-card p-1.5">
      <View class="flex-row items-end gap-1">
        <View class="min-w-0 flex-1">
          <MessageInput autoFocus label={t(conversation() ? "ask.more" : "ask.title")} value={question()} onChange={(text) => { question.set(text); refused.set(false); }} onSubmit={send} />
        </View>
        <If when={writing()} else={<IconButton primary label={t("composer.send")} icon={icons.arrowUp} disabled={!question().trim()} onPress={send} />}>
          <IconButton label={t("composer.stop")} icon={icons.circleStop} disabled={reply()?.run.state === "cancelling"} onPress={() => store.engine.stop(chat())} />
        </If>
      </View>
      <If when={refused()}>
        <View class="flex-row items-center gap-2 px-3 pb-1.5 pt-1">
          <Text role="alert" class="min-w-0 flex-1 text-sm text-destructive">{t("ask.notSent")}</Text>
          <Button size="xs" label={t("ask.open")} onPress={openPage} />
        </View>
      </If>
      <If when={reply()}>
        {(answer) => (
          <View role="region" accessibilityLabel={t("ask.answer")} class="mt-1.5 border-t border-border">
            <Scroll class="max-h-96" contentClass="gap-2 px-3 py-3">
              <Text class="select-text line-clamp-3 text-sm leading-5 text-muted-foreground">{asked()}</Text>
              <Reply message={answer()} version={{ index: 1, count: 1 }} asked last modelName={modelName(store.models(), answer().model)} temporary={false} sample={props.sample} saveFile={store.saveFile}
                reconnecting={store.reconnecting().includes(answer().id)} makingRoom={makingRoom(conversation())} onProof={openPage}
                aloud={store.aloud} shown={(id) => open() && reply()?.id === id}
                partOpen={(index) => Boolean(opened()[`${answer().id} ${index}`])}
                onTogglePart={(index) => opened.update((all) => ({ ...all, [`${answer().id} ${index}`]: !all[`${answer().id} ${index}`] }))} />
            </Scroll>
            <View class="flex-row justify-end px-1.5 pt-1.5"><Button label={t("ask.open")} onPress={openPage} /></View>
          </View>
        )}
      </If>
    </View></View>
  );
}
