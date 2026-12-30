// A small window that takes a question from anywhere on the desktop and shows the answer, in a chat of its own.
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { currentWindow, GlobalShortcut, type MenuItem, Window } from "nsh/desktop";
import { Button, IconButton, icons } from "../ui";
import { announceReply } from "./announce-reply";
import { askKeys, choosing } from "./ask-keys";
import { activePath, textOf } from "./engine/tree";
import { errorText, t } from "./i18n";
import { MessageInput } from "./MessageInput";
import { copied, copyReply, endedEarly, ReplyText } from "./Messages";
import type { ChatStore } from "./store";

const ID = "ask";

interface Page {
  store: ChatStore;
  /** Opens a chat on the page. */
  open: (chat: string) => void;
}
/** The chat page there is. */
let page: Page | undefined;
/** Stays while the window is closed, and until it is asked. */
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
    Window.get(ID)?.close();
  });
}

/** Listens to the keys that were chosen, and returns the tray's entry. `show` brings the chat's page to the front. */
export function askEntry(show: () => void): () => MenuItem {
  const open = () => {
    const asked = page;
    if (!asked) return show();
    Window.open(() => <AskWindow {...asked} show={show} />, {
      id: ID, kind: "popup", title: t("ask.title"), defaultSize: { width: 640, height: 56 }, sizeToContent: "height", defaultPosition: "center",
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
  const conversation = computed(() => store.conversations().find(({ id }) => id === chat()));
  const messages = computed(() => { const asked = conversation(); return asked ? activePath(asked) : []; });
  const reply = computed(() => { const last = messages().at(-1); return last?.role === "assistant" ? last : undefined; });
  const asked = () => { const last = messages().at(-2); return last && textOf(last); };
  const writing = () => reply()?.status === "streaming";
  /** Why there is no whole answer. What can be done about it is on the page. */
  const trouble = () => {
    const ended = reply();
    return ended?.error ? errorText(ended.error.kind) : ended && (endedEarly(ended) ?? (ended.status === "stopped" ? t("message.stopped") : undefined));
  };
  /** The thoughts and searches that are unfolded. */
  const opened = signal<Readonly<Record<string, boolean>>>({});
  const refused = signal(false);
  const send = () => {
    const text = question().trim();
    if (!text || writing()) return;
    const id = store.ask(text, chat());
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
    const id = chat();
    win.close();
    if (id) props.open(id);
    props.show();
  };
  return (
    <View class="rounded-3xl border border-input bg-card p-1.5">
      <View class="flex-row items-end gap-1">
        <View class="min-w-0 flex-1">
          <MessageInput autoFocus label={t(chat() ? "ask.more" : "ask.title")} value={question()} onChange={(text) => { question.set(text); refused.set(false); }} onSubmit={send} />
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
              <ReplyText message={answer()} saveFile={store.saveFile} partOpen={(index) => Boolean(opened()[`${answer().id} ${index}`])}
                onTogglePart={(index) => opened.update((all) => ({ ...all, [`${answer().id} ${index}`]: !all[`${answer().id} ${index}`] }))} />
              <If when={trouble()}>{(text) => <Text role="alert" class="text-sm leading-5 text-muted-foreground">{text()}</Text>}</If>
            </Scroll>
            <View class="flex-row items-center justify-end gap-1.5 px-1.5 pt-1.5">
              <If when={!writing() && textOf(answer())}>
                <Button variant="ghost" label={t(copied() === answer().id ? "common.copied" : "message.copyReply")} icon={copied() === answer().id ? icons.check : icons.copy} onPress={() => void copyReply(answer())} />
              </If>
              <Button label={t("ask.open")} onPress={openPage} />
            </View>
          </View>
        )}
      </If>
    </View>
  );
}
