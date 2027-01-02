// A document to write in, beside the chat. The person types in it, or has a model write a
// selected passage anew.
import { cleanup, computed, effect, type InputRef, type Signal, signal, Text, untracked, View, type JSX } from "nsh";
import { Input, RichEditor, setTextSelection, undo } from "nsh/base";
import { Button, Icon, IconButton, icons, isPhone } from "../../ui";
import { FLOATING } from "../../ui/motion";
import { notify } from "../../ui/Notifications";
import { copyDocument } from "../clipboard";
import { MAX_DOCUMENT, MAX_DOCUMENTS, type Pen } from "../engine/documents";
import { MAX_PASSAGE, type Passage } from "../engine/rewrite";
import { ChatError } from "../engine/types";
import { errorText, t } from "../i18n";
import { MessageInput } from "../MessageInput";
import { Notice } from "./parts";
import { openWriting, positionMap, positions, rangeOf, sourcePositions, type Writing } from "./writing";

/** A document that is written in. */
export interface WrittenItem {
  kind: "written";
  pen: Pen;
  /** Whether the editor has words that the pen does not have yet. */
  behind: Signal<boolean>;
  /** Whether a model can be asked now. */
  asks: () => boolean;
  discard: (pen: Pen) => Promise<boolean>;
  rewrite: (passage: Passage, wish: string, signal: AbortSignal) => Promise<{ text: string; verified: boolean }>;
}

/** In the look of a reply, so that a document does not change when it can be written in. */
const LOOK = {
  content: "px-5 py-5 gap-4",
  nodes: {
    paragraph: "text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground",
    "heading[level=1]": "text-2xl font-semibold text-foreground", "heading[level=2]": "text-xl font-semibold text-foreground", "heading[level=3]": "text-base font-semibold text-foreground", heading: "text-base font-semibold text-foreground",
    bulletList: "pl-6 gap-1", orderedList: "pl-6 gap-1", taskList: "gap-1", taskItem: "gap-2",
    blockquote: "border-l-2 border-input pl-3 gap-2", codeBlock: "rounded-(--radius-code) bg-muted p-3 font-mono text-sm leading-5 text-foreground",
    horizontalRule: "h-px bg-border", table: "self-start border-l border-t border-border", tableCell: "border-b border-r border-border px-3 py-1.5", tableHeader: "border-b border-r border-border bg-muted px-3 py-1.5 font-semibold",
  },
  marks: { bold: "font-semibold", code: "rounded-(--radius-tag) bg-muted px-1 font-mono text-[0.9em]", link: "text-success underline" },
  taskCheckbox: "mt-1 size-4 rounded-(--radius-tag) border border-input items-center justify-center", taskCheckmark: "text-foreground",
};

const SAID = { saved: "document.saved", device: "document.onDevice", unsafe: "document.notSaved" } as const;
/** Where the words of a document are. */
export const savedText = (pen?: Pen) => t(SAID[pen?.status() ?? "saved"]);

// A new view of the same pen takes the keyboard only from its own editor.
type Place = { text: string; start: number; end: number };
type Cursor = Place & { rich?: Place };
export type EditorFocus = WeakMap<Pen, () => Cursor>;
function focusOf({ pen, cursor, focused }: EditorProps, read: () => Cursor) {
  const onFocus = () => focused.set(pen, read);
  if (cursor) onFocus();
  const onBlur = () => { if (focused.get(pen) === read) focused.delete(pen); };
  cleanup(() => {
    if (focused.get(pen) !== read) return;
    const cursor = untracked(read);
    focused.set(pen, () => cursor);
  });
  return { autoFocus: Boolean(cursor), onFocus, onBlur };
}

interface EditorProps extends WrittenItem {
  focused: EditorFocus;
  cursor?: Cursor;
  /** Takes the whole text after an edit. False when it is too long or not made from the newest text: then the edit is taken back. */
  change: (text: string, letters?: number) => boolean;
  /** Keeps a passage of the model that could not go in, so that the person can copy it. */
  offer: (text: string) => void;
  /** Ends with the whole document, and not when a newer text takes the place of this one. */
  closed: AbortSignal;
  onClose: () => void;
}

export function DocumentEditor(given: WrittenItem & { focused: EditorFocus; onClose: () => void }) {
  const item = untracked(() => ({ ...given }));
  const { pen, focused } = item;
  untracked(pen.settle);
  /** The text as the editor below has it. When somebody else's is newer, another editor begins with that. */
  let shown = untracked(pen.current).value.text;
  const round = signal(0);
  effect(() => {
    const { text } = pen.current().value;
    if (text !== shown) untracked(() => round.update((count) => count + 1));
    shown = text;
  });
  /** For one editor: what it makes of a text that is no longer the newest is refused, and kept for the person. */
  const changeFrom = (own: string) => (text: string, letters?: number) => {
    const before = shown;
    shown = text;
    if (pen.change(own, text, letters)) { own = text; return true; }
    shown = before;
    if (own === before) tooLong(); else offered.set(text);
    return false;
  };
  const offered = signal<string | undefined>(undefined);
  const lifetime = new AbortController();
  // Keep the rich editor's history while a change needs the Markdown editor.
  let rich: Writing | undefined;
  cleanup(() => { lifetime.abort(); rich?.dispose(); });
  const editor = { ...item, offer: offered.set, closed: lifetime.signal };
  return (
    <View class="min-h-0 flex-1">
      <If when={pen.deleted()} else={<If when={pen.full()}><Notice text={t("document.unsavedFull", { count: MAX_DOCUMENTS })} /></If>}>
        <Notice text={t("document.deletedElsewhere")}>
          <Button size="xs" label={t("document.keep")} onPress={() => void pen.keep()} />
          <Button size="xs" variant="danger" label={t("common.delete")} onPress={() => void item.discard(pen).then((done) => { if (done) item.onClose(); })} />
        </Notice>
      </If>
      <If when={offered()}>{(text) => (
        <Notice text={t("document.offered")}>
          <Button size="xs" label={t("document.copy")} onPress={() => copyDocument(text())} />
          <Button size="xs" label={t("common.dismiss")} onPress={() => offered.set(undefined)} />
        </Notice>
      )}</If>
      <Each of={[round()]}>{() => {
        const { text } = untracked(pen.current).value;
        const previous = pen.previousEdit();
        const change = changeFrom(text);
        const was = untracked(() => focused.get(pen)?.());
        focused.delete(pen);
        const map = was && positionMap(was.text, text);
        const cursor = was && map && { text, start: map(was.start), end: map(was.end), rich: was.rich };
        if (rich && rich.read() !== (previous ?? text)) {
          rich.dispose();
          rich = undefined;
        }
        rich ??= openWriting(previous ?? text, tooLong);
        if (previous && rich?.revise(text) !== true) {
          return <PlainEditor {...editor} change={change} cursor={cursor} restore={() => round.update((count) => count + 1)} />;
        }
        return rich ? <Editor {...editor} change={change} cursor={cursor} writing={rich} /> : <PlainEditor {...editor} change={change} cursor={cursor} />;
      }}</Each>
    </View>
  );
}

const tooLong = () => void notify(t("document.tooLong", { count: MAX_DOCUMENT }), "neutral");

/** Below the title: where the words are, and what is done with all of it. */
function Bar(props: { pen: Pen; behind?: boolean; canUndo: boolean; onUndo: () => void; onClose: () => void }) {
  return (
    <View class="flex-row items-center gap-1 border-b border-border py-1.5 pl-5 pr-3">
      <Text testID="saved" class="min-w-0 flex-1 text-xs text-muted-foreground" classList={{ "text-warning": props.behind || props.pen.status() === "unsafe" }}>
        {props.behind ? t("document.notSaved") : props.pen.status() === "saved" && !props.pen.current().revision ? t("document.untouched") : savedText(props.pen)}
      </Text>
      <Button size="sm" variant="ghost" label={t("common.undo")} disabled={!props.canUndo} onPress={props.onUndo} />
      <Button size="sm" variant="ghost" label={t("document.done")} onPress={props.onClose} />
    </View>
  );
}

const SMALL = isPhone ? "xs" : "sm";

/** Typing within this time is one step to undo. */
const STEP = 1000;

/** The Markdown itself. A screen reader knows it as any other field. */
function PlainEditor(props: EditorProps & { restore?: () => void }) {
  const text = signal(untracked(props.pen.current).value.text);
  const previous = props.pen.previousEdit();
  const past = signal<readonly string[]>(previous ? [previous] : []);
  let last = 0;
  let input: InputRef | undefined;
  const cursor = props.cursor;
  let selection = cursor ? { start: cursor.start, end: cursor.end } : { start: 0, end: 0 };
  const focus = focusOf(props, () => ({ text: text(), ...selection }));
  const write = (value: string) => {
    const before = text();
    text.set(value);
    if (props.change(value)) return true;
    requestAnimationFrame(() => text.set(before));
    return false;
  };
  cleanup(props.pen.connect({
    settle: () => {},
    apply(value) {
      const before = text(), { start, end } = selection;
      if (!write(value)) return false;
      const map = positionMap(before, value);
      input?.setSelection(map(start), map(end));
      last = 0;
      past.update((all) => [...all, before]);
      return true;
    },
  }));
  const undoLast = () => {
    last = 0;
    const before = past().at(-1);
    if (before === undefined || !write(before)) return;
    past.update((all) => all.slice(0, -1));
    if (!past().length) props.restore?.();
  };
  return <>
    <Bar pen={props.pen} canUndo={past().length > 0} onUndo={undoLast} onClose={props.onClose} />
    <Notice text={t("document.onlyPlain")} />
    <Input multiline {...focus} selectedRange={cursor && selection} ref={(field) => { input = field; }} onSelectionChange={(range) => { selection = range; }}
      onCompositionChange={props.pen.composition} value={text()} accessibilityLabel={t("document.text")} testID="document-source" autoCorrect={false} class="min-h-0 flex-1 px-5 py-5 font-mono text-sm leading-6 text-foreground"
      onChange={({ value }) => {
        const before = text(), now = Date.now();
        if (!write(value)) return;
        if (now - last > STEP) past.update((all) => [...all, before]);
        last = now;
      }} />
  </>;
}

function Editor(props: EditorProps & { writing: Writing }): JSX.Element {
  const { writing } = props;
  const { session } = writing;
  const cursor = props.cursor;
  if (cursor) {
    // Two rich views share editor positions, including empty lines and block boundaries.
    const { start, end } = cursor.rich ?? cursor;
    const map = cursor.rich ? positionMap(cursor.rich.text, positions(session.doc.content ?? [])) : sourcePositions(session, cursor.text).rich;
    session.run(setTextSelection(map(start), map(end)));
  }
  const focus = focusOf(props, () => {
    const text = writing.read();
    const map = sourcePositions(session, text).plain;
    const { from, to } = rangeOf(session);
    return { text, start: map(from), end: map(to), rich: { text: positions(session.doc.content ?? []), start: from, end: to } };
  });
  cleanup(() => untracked(() => {
    if (timer) { take(); void props.pen.save(); }
  }));
  const steps = signal(session.undoDepth);
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** How long the last look at the whole text took. */
  let cost = 0;
  /** Takes over what the editor has now. */
  const take = () => {
    clearTimeout(timer);
    timer = undefined;
    const at = Date.now();
    const taken = props.change(writing.read(), session.characters());
    if (!taken) session.run(undo());
    cost = Date.now() - at;
    props.behind.set(false);
    steps.set(session.undoDepth);
    return taken;
  };
  session.on("update", () => {
    if (cost < 10) return void take();
    // A long text is not read for each key.
    props.behind.set(true);
    timer ??= setTimeout(take, Math.min(500, cost * 4));
  });
  const settle = () => { if (timer) take(); };
  session.on("blur", settle);
  // The native session can be a key ahead of its next update notification.
  cleanup(props.pen.connect({
    settle: take,
    apply(text) {
      const revised = writing.revise(text);
      return revised === true ? take() : revised;
    },
  }));

  const selected = signal(false);
  session.on("selectionUpdate", () => { const { from, to } = rangeOf(session); selected.set(to > from); });
  /** What a model is writing now. */
  const asking = signal<AbortController | undefined>(undefined);
  effect(() => session.setEditable(!asking()));
  let gone = false;
  cleanup(() => { gone = true; });
  const wishing = signal(false);
  const wish = signal("");
  effect(() => { if (!selected() && !asking()) wishing.set(false); });

  const ask = async (words: string) => {
    settle();
    const passage = writing.passage();
    if (!passage) return;
    if (passage.text.length > MAX_PASSAGE) return void notify(t("document.passageTooLong"), "neutral");
    const stop = new AbortController();
    props.closed.addEventListener("abort", () => stop.abort(), { once: true });
    asking.set(stop);
    wishing.set(false);
    try {
      await props.pen.save();
      if (stop.signal.aborted) return;
      const { text, verified } = await props.rewrite(passage, words, stop.signal);
      if (stop.signal.aborted) return;
      if (gone) return props.offer(text);
      session.setEditable(true);
      if (!writing.replace(text, passage) || !take()) return props.offer(text);
      if (!verified) notify(t("document.unverified"), "danger");
      wish.set("");
    } catch (error) {
      if (!stop.signal.aborted) notify(`${t("document.notWritten")} ${errorText(error instanceof ChatError ? error.kind : "service")}`, "danger");
    } finally {
      if (asking() === stop) asking.set(undefined);
      // One types on behind the new words, or has the passage still selected. On a phone that would bring up the keyboard.
      if (!isPhone) requestAnimationFrame(() => { if (!gone && !untracked(asking)) session.focus(); });
    }
  };
  const stop = () => { asking()?.abort(); asking.set(undefined); };

  const shown = computed(() => Boolean(asking()) || (selected() && props.asks()));
  let field: InputRef | undefined;
  const menu = () => (
    <View role="toolbar" accessibilityLabel={t("document.menu")} class={`flex-row items-center gap-1.5 p-1.5 ${isPhone ? "flex-wrap border-t border-border bg-popover" : `rounded-(--radius-popup) ${FLOATING}`}`}>
      <If when={!asking()} else={<>
        <View class="animate-spin motion-reduce:animate-none pl-1"><Icon source={icons.loaderCircle} muted /></View>
        <Text role="status" class="px-1 text-sm text-foreground">{t("document.writing")}</Text>
        <Button size="sm" label={t("preview.stop")} onPress={stop} />
      </>}>
        <If when={!wishing()} else={
          <View class="min-w-0 flex-row items-center gap-1" style={{ width: isPhone ? "100%" : 320 }}>
            <IconButton ghost size="sm" label={t("common.cancel")} icon={icons.chevronLeft} onPress={() => wishing.set(false)} />
            <View class="min-w-0 flex-1"><MessageInput ref={(input) => { field = input; }} label={t("document.wish")} testID="wish" maxLines={3} value={wish()} onChange={wish.set} onSubmit={() => { if (wish().trim()) void ask(wish().trim()); }} onEscape={() => wishing.set(false)} /></View>
            <IconButton size="sm" label={t("document.change")} icon={icons.arrowUp} disabled={!wish().trim()} onPress={() => void ask(wish().trim())} />
          </View>
        }>
          <Button size={SMALL} label={t("document.own")} onPress={() => { wishing.set(true); requestAnimationFrame(() => field?.focus()); }} />
        </If>
      </If>
    </View>
  );

  return <>
    <Bar pen={props.pen} behind={props.behind()} canUndo={steps() > 0 && !asking()} onUndo={() => { session.run(undo()); take(); }} onClose={props.onClose} />
    <RichEditor editor={session} {...focus} onCompositionChange={props.pen.composition} class="min-h-0 flex-1" testID="document" accessibilityLabel={t("document.text")} placeholder={t("document.empty")} classes={LOOK}
      autoCorrect autoCapitalize="sentences" scrollMargin={{ top: 16, bottom: 64 }} bubbleMenuPlacement="bottom"
      bubbleMenu={isPhone ? undefined : <If when={shown()}>{menu()}</If>} />
    {/* On a phone the system's own menu is at the selection. */}
    <If when={isPhone && shown()}>{menu()}</If>
  </>;
}
