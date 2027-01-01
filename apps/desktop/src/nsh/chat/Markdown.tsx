import { cleanup, Clipboard, computed, effect, linkedSignal, reduceMotion, signal, Text, token, untracked, View, type JSX } from "nsh";
import { TextView, type TextViewCodeBlock, type TextViewDocument, type TextViewProps, type TextViewRef, type TextViewTable } from "nsh/base";
import { ActionMenu, Button, Icon, IconButton, icons, LIT_QUIET, Unfold, WorkingMark } from "../ui";
import { notify } from "../ui/Notifications";
import { copyItem } from "./clipboard";
import { colorCode, warmColors } from "./code-colors";
import { createLiveText, type LiveText } from "./engine/live-text";
import type { Source } from "./engine/types";
import type { Found } from "./find";
import { Formula } from "./Formula";
import { createStretches, fadedIn, growingDocument, piecesOf, thinned } from "./growing-document";
import { tableHtml, toCsv, toTsv } from "./formats";
import { t } from "./i18n";
import { asDocument, heavyWhileWritten, isHeavy, readReply } from "./markdown-document";
import { openLink } from "./open-link";
import type { SaveFile } from "./save-file";
import { onBeats } from "./smooth-text";

const READING = "text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground";
const FOLD_OVER = 40;
const FOLDED = 20;
const BEFORE = 5;
const COLORED = 200;
/** The least width of a table's column. NSH takes half of the longest text, so that one column can fill a phone. */
const COLUMN = 136;
/** What a formula stands between: `$`, `\(`, `\[`, or the fence of a block of code. With more of them, words for all formulas could take too long. */
const MATH_MARKS = /\$|\\[()[\]]|```|~~~/g;
const MOST_MATH_MARKS = 300;

/**
 * NSH colors blocks that come into view for up to 4 ms of each frame, and draws the
 * others again when their colors are there. A page that moves on a slow device shows
 * that as a jerk. So a block that comes into view meanwhile is plain, and gets its
 * colors once the page rests.
 */
const uncolored = new Set<() => void>();
let coloring = 0;
/** One block in each frame, so that a page that moves again does not wait for all. */
const colorNext = (resting: () => boolean) => {
  cancelAnimationFrame(coloring);
  if (!uncolored.size || !resting()) return;
  coloring = requestAnimationFrame(() => {
    const [color] = uncolored;
    if (color && resting()) {
      uncolored.delete(color);
      color();
    }
    colorNext(resting);
  });
};

/** Which long code blocks of a reply are shown whole. */
export interface CodeFolds {
  /** Whether the page moves now. */
  moving: () => boolean;
  isOpen: (code: string) => boolean;
  /** The line to have in view, of a search. */
  found: (code: string) => number | undefined;
  toggle: (code: string) => void;
}

/** A text that marks what was found in it, and brings the match gone to into view. */
export function FoundText(props: TextViewProps & { found?: Found }) {
  let view: TextViewRef | undefined;
  effect(() => {
    const { ranges, current } = props.found ?? {};
    const range = current === undefined ? undefined : ranges?.[current];
    // By then a row that was out of view has its place.
    if (range) requestAnimationFrame(() => view?.revealRange(range));
  });
  return <TextView {...props} ref={(ref) => { view = ref; }} searchMatches={props.found?.ranges} currentSearchMatch={props.found?.current} />;
}

/** A device that takes this long for a frame, so many times in a row, is spared the fading. */
const SLOW_FRAME = 90;
const SLOW_FRAMES = 4;
/** So many of the last pieces can have words that still come in, short ones such as titles among them. */
const COMING = 5;
/** After this long without a new word the end of the text shows that more is to come. Models often rest for half a second, and a mark for a moment only flickers. */
const PAUSE = 1000;

type Stretches = ReturnType<typeof createStretches>;

/** The code at the end of a text: once its own end is there, the finished block goes on with the words that still come in. */
interface Ending { code: string; stretches?: Stretches }

/** This code as it shows while its newest letters come in. */
const comingCode = (code: string, young: ReturnType<Stretches["of"]>): TextViewDocument => ({ blocks: [{ type: "codeBlock", code, content: piecesOf(code, 0, young, performance.now()).map(({ text, share }) =>
  share < 1 ? { type: "textStyle" as const, color: thinned(token("foreground"), share), content: [{ type: "text" as const, text }] } : { type: "text" as const, text }) }] });

/** How much of the newest letters of a growing text is there, in each frame until all are. `soft`: whether what came last came word by word. */
function createFading(letters: () => number | undefined, soft: () => boolean, stretches = createStretches()) {
  const tick = signal(0);
  let slow = 0;
  let last = Infinity;
  const young = () => {
    tick();
    const count = letters();
    if (count === undefined) return [];
    return stretches.of(count, performance.now(), soft() && !reduceMotion() && slow < SLOW_FRAMES);
  };
  const steps = onBeats((now) => {
    if (slow < SLOW_FRAMES) slow = now - last > SLOW_FRAME ? slow + 1 : 0;
    tick.set(untracked(tick) + 1);
    const more = untracked(young).length > 0;
    last = more ? now : Infinity;
    return more;
  });
  effect(() => {
    letters();
    steps.start();
  });
  cleanup(steps.stop);
  return young;
}

/** Whether what shows of a text that is still written has not grown for a while: no word came, or a formula or a cell waits for its end. */
function pauses(shown: () => unknown, live: () => boolean) {
  const waiting = linkedSignal(() => { shown(); return false; });
  effect(() => {
    shown();
    if (!live()) return;
    const timer = setTimeout(() => waiting.set(true), PAUSE);
    cleanup(() => clearTimeout(timer));
  });
  // Remembered, so that what arrives and does not show yet does not make the mark anew.
  return computed(() => live() && waiting());
}

/**
 * A reply's Markdown. Remote images are never loaded: the request alone would
 * tell their host who reads the reply, and a prompt could smuggle text out in
 * the address. The address shows instead, and opens only when the user asks.
 */
export function Markdown(props: MarkdownProps): JSX.Element {
  const whileWritten = heavyWhileWritten();
  const live = createLiveText();
  // The search counts and marks in the whole text, as it was sent, so that is what shows with it.
  const now = computed(() => props.streaming && !props.found ? live.read(props.text) : undefined);
  const heavy = computed(() => (now() ? whileWritten : isHeavy)(props.text));
  /** Code that is still written has a view of its own, which grows. Within the other it would be made anew with each change. */
  const open = computed(() => now()?.code);
  /** What is before it. */
  const written = computed(() => {
    const text = now();
    return text && { ...text, shown: text.shown.slice(0, text.code?.from) };
  });
  const ending: Ending = { code: "" };
  const width = signal(Infinity);
  return (
    <If when={!heavy()} else={<FoundText selectable found={props.found} document={asDocument(props.text)} class={READING} />}>
      <View class="gap-4" onLayout={({ bounds }) => width.set(bounds.size.width)}>
        <If when={!open() || written()?.shown.trim()}><Written {...props} live={written()} last={!open()} ending={ending} width={width()} /></If>
        <If when={open()}>{(code) => <OpenCode language={code().language} code={code().code} soft={props.soft !== false} ending={ending} />}</If>
      </View>
    </If>
  );
}

interface MarkdownProps {
  text: string;
  /** What its `[n]` may mean. */
  sources?: readonly Source[];
  streaming: boolean;
  /** False if what came last was there at once, and not word by word. */
  soft?: boolean;
  /** Absent for a reply seen while it was written: what is on the page stays. */
  folds?: CodeFolds;
  saveFile?: SaveFile;
  found?: Found;
  /** What stands in the finished text in place of this code, if anything does. */
  instead?: (code: string) => (() => JSX.Element) | undefined;
}

function Written(props: MarkdownProps & { /** What of it shows while it is written. */ live?: LiveText; /** Nothing follows it, such as code. */ last: boolean; ending: Ending; width: number }) {
  const inWords = computed(() => !props.live && (props.text.match(MATH_MARKS)?.length ?? 0) <= MOST_MATH_MARKS);
  // A reply seen while it is written keeps its views after that.
  const read = growingDocument();
  const grown = computed(() => props.found ? undefined : props.live ? read.grow(props.live, props.sources) : read.finish(props.text, props.sources));
  // These stay the same while only the last piece grows.
  const count = computed(() => grown()?.pieces.length ?? 0);
  const places = computed(() => Array.from({ length: count() }, (_, index) => index));
  const inPieces = computed(() => count() > 0);
  const young = createFading(() => grown()?.letters, () => props.soft !== false);
  const waiting = pauses(() => `${count()} ${grown()?.letters ?? props.text.length}`, () => Boolean(props.live) && props.last);
  /** Only the last ones have something to do when the text grows: their words still come in. */
  const pieceAt = (index: () => number) => {
    const last = computed(() => index() === count() - 1);
    const piece = computed(() => {
      const shown = grown()?.pieces[index()];
      if (!shown) return { blocks: [] };
      return index() < count() - COMING ? shown.document : fadedIn(shown, young(), performance.now(), { text: token("foreground"), link: token("success"), muted: token("muted-foreground") });
    });
    return view(() => ({ document: piece() }), last);
  };
  const view = (shown: () => Pick<TextViewProps, "document" | "markdown">, last: () => boolean) => (
    <FoundText
      found={props.found}
      document={shown().document}
      selectable
      renderCodeBlock={(block) => <CodeBlock block={block} writing={Boolean(props.live) && props.text.trimEnd().endsWith(block.code)} folds={props.folds} ending={props.ending} soft={props.soft !== false} instead={props.live ? undefined : props.instead} />}
      // NSH 0.12 cannot hand out a table with a match in it ("Inline::SearchMatch cannot be serialized"). Its room goes too.
      renderTableActions={props.found ? undefined : (table) => <TableMenu table={table} saveFile={props.saveFile} />}
      onLinkPress={({ url }) => openLink(url)}
      markdown={shown().markdown}
      options={{ streaming: Boolean(props.live) }}
      streamingCaret={waiting() && last() ? <Caret /> : undefined}
      renderMath={(formula) => <Formula formula={formula} inWords={inWords()} width={props.width} />}
      renderImage={(image) => <ImageLink source={image.src} alt={image.alt} />}
      class={`gap-4 ${READING}`}
      classes={{
        // Closer to their own text than to the one before. NSH gives them twice the room that other chats do.
        heading: "mt-3 -mb-1.5",
        heading1: "text-[22px] leading-[30px] tracking-[-0.018em]",
        heading2: "text-[19px] leading-7 tracking-[-0.014em]",
        code: "rounded-[6px] bg-accent px-1.5 py-px text-[0.85em] text-foreground",
                heading3: "text-base leading-6",
        link: "text-success",
        // The gap after a bullet or number is as in other chats: NSH's own is half of it.
        listMarker: "mr-1.5",
        // A done task is ticked and dim, not struck out as if it were deleted.
        listItemContent: "ml-1.5 no-underline",
        // Without columns of its own the grid makes all alike. Only lines between the rows.
        tableGrid: `min-w-0 grid-cols-none auto-cols-[minmax(${COLUMN}px,auto)] border-l-0 border-t-0`,
        tableHead: "bg-transparent",
        tableCell: "border-r-0 border-border px-5 py-2.5 text-[15px] leading-6",
        tableHeaderCell: "border-r-0 border-border px-5 py-2 text-[13px] leading-5 font-medium text-muted-foreground",
        // For a finger its menu has a line of its own, which is room enough above it.
        table: `group/table ${props.found ? "" : "pointer-coarse:-mt-3"}`,
      }}
    />
  );
  // One that is too long to be read anew in each frame is read by NSH as it grows, and its sources become links at its
  // end. What is looked for has its places in the whole reading.
  const whole = computed(() => inPieces() ? {} : props.live && !props.found ? { markdown: props.live.shown }
    : { document: readReply(props.live?.shown ?? props.text, props.sources, { streaming: Boolean(props.live) }) });
  return (
    <If when={inPieces()} else={view(whole, () => true)}><Each of={places()}>{pieceAt}</Each></If>
  );
}

/** Code under a line with its language, if it names one, and the button that copies it. */
function CodeFrame(props: { language?: string; code: string; /** A press on its button would be lost, or copy a part. */ writing: boolean; children: JSX.Element }) {
  const copied = signal(false);
  const copy = async () => {
    await Clipboard.writeText(props.code);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };
  return (
    <View class="overflow-hidden rounded-(--radius-code) bg-code">
      {/* Over the code, which would take a part of the button from a finger. */}
      <View class="z-10 flex-row items-center justify-between pl-5 pr-2 pt-2 pointer-coarse:pr-(--touch-over) pointer-coarse:pt-(--touch-over)">
        <Text class="min-w-0 shrink truncate text-xs text-muted-foreground">{props.language}</Text>
        <IconButton ghost size="xs" label={copied() ? t("common.copied") : t("message.copyCode")} icon={copied() ? icons.check : icons.copy} disabled={props.writing} onPress={() => void copy()} />
      </View>
      {props.children}
    </View>
  );
}

const CODE_CLASSES = { codeBlock: "rounded-none border-0 bg-transparent", codeBlockCode: "px-5 pb-5 pt-1.5 text-[14px] leading-[23px]" };

/** Code whose end is yet to come. It has no colors, which would take more of each frame the longer it gets. */
function OpenCode(props: { language: string; code: string; soft: boolean; ending: Ending }) {
  const stretches = createStretches();
  const young = createFading(() => props.code.length, () => props.soft, stretches);
  props.ending.stretches = stretches;
  effect(() => { props.ending.code = props.code; });
  const waiting = pauses(() => props.code, () => true);
  // By its end the colors are quickly there.
  let warm = false;
  effect(() => { warm ||= warmColors(props.language, props.code); });
  return (
    <CodeFrame language={props.language} code={props.code} writing>
      <TextView selectable codeBlockLanguageLabel={false} document={comingCode(props.code, young())} streamingCaret={waiting() ? <Caret inCode /> : undefined} classes={CODE_CLASSES} />
    </CodeFrame>
  );
}

function CodeBlock(props: Parameters<typeof WrittenCode>[0] & Pick<MarkdownProps, "instead">) {
  return <If when={props.instead?.(props.block.code)} else={<WrittenCode {...props} />}>{(other) => other()()}</If>;
}

function WrittenCode(props: { block: TextViewCodeBlock; /** What it goes on from, if it was written by itself until now. */ ending?: Ending; /** Whether its newest words came word by word. */ soft?: boolean; /** Whether its own end is to come, as for one in a list. */ writing: boolean; folds?: CodeFolds }) {
  const { code, language } = props.block;
  const lines = code.split("\n");
  const long = Boolean(props.folds) && lines.length > FOLD_OVER;
  const open = () => !long || Boolean(props.folds?.isOpen(code));
  /** A folded block starts at the line looked for, with a few before it. */
  const from = () => Math.max(0, Math.min((props.folds?.found(code) ?? 0) - BEFORE, lines.length - FOLDED));
  const moving = () => Boolean(props.folds?.moving());
  const colored = signal(untracked(() => !moving()));
  if (!untracked(colored)) {
    const color = () => colored.set(true);
    uncolored.add(color);
    cleanup(() => uncolored.delete(color));
    effect(() => {
      if (moving()) return;
      const rested = setTimeout(() => colorNext(() => !untracked(moving)), 0);
      cleanup(() => clearTimeout(rested));
    });
  }
  // One whose end is to come is made anew in each frame.
  const block = colorCode(
    () => open() ? code : lines.slice(from(), from() + FOLDED).join("\n"),
    () => !colored() || props.writing || (lines.length > COLORED && open()) ? undefined : language,
  );
  const { ending } = props;
  const goesOn = ending?.stretches && ending.code !== "" && code.startsWith(ending.code);
  const young = goesOn ? createFading(() => code.length, () => props.soft !== false, ending.stretches) : undefined;
  if (goesOn) ending.stretches = undefined;
  return (
    <View class="gap-2" testID={block.colored() ? "code-colored" : "code"}>
      <CodeFrame language={language} code={code} writing={props.writing}>
        <TextView
          selectable
          codeBlockLanguageLabel={false}
          document={young?.().length ? comingCode(code, young()) : block.document()}
          classes={CODE_CLASSES}
        />
      </CodeFrame>
      <If when={long}>
        <View class="flex-row">
          <Button size="xs" variant="ghost" icon={open() ? icons.chevronUp : icons.chevronDown} label={open() ? t("message.codeLess") : t("message.codeAll", { count: lines.length })} onPress={() => props.folds?.toggle(code)} />
        </View>
      </If>
    </View>
  );
}

/** With a mouse, at the end of the head line, between the last title and the edge of the page, where the pointer or the keyboard is at the table. */
const AT_HEAD = "pointer-fine:absolute pointer-fine:-right-3 pointer-fine:top-full pointer-fine:mt-1.5 pointer-fine:z-10 opacity-0 group-hover/table:opacity-100 focus:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100";

/** Copying gives a table to documents and cells to spreadsheets. */
function TableMenu(props: { table: TextViewTable; saveFile?: SaveFile }) {
  const save = async (saveFile: SaveFile) => {
    try {
      await saveFile("table.csv", toCsv(props.table));
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  const width = signal(Infinity);
  const wide = () => props.table.head.length * COLUMN > width();
  return (
    <View class="flex-row items-center justify-end" onLayout={({ bounds }) => width.set(bounds.size.width)}>
      <If when={wide()}><Text class="min-w-0 flex-1 text-xs text-muted-foreground">{t("table.wide")}</Text></If>
      <ActionMenu align="end" label={t("table.options")} class={`${AT_HEAD} size-6 pointer-coarse:size-(--touch) items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`}
        sections={[{ actions: [
          { label: t("table.copy"), icon: icons.copy, symbol: "doc.on.doc", onSelect: () => void copyItem({ text: toTsv(props.table), html: tableHtml(props.table) }) },
          ...(props.saveFile ? [{ label: t("table.save"), icon: icons.download, symbol: "square.and.arrow.down", onSelect: () => void save(props.saveFile!) }]
            : [{ label: t("table.copyCsv"), icon: icons.copy, symbol: "tablecells", onSelect: () => void copyItem({ text: toCsv(props.table).slice(1) }) }]),
        ] }]}>
        <Icon source={icons.ellipsis} size={14} muted />
      </ActionMenu>
    </View>
  );
}

/** At the end of a text that pauses. */
function Caret(props: { /** Within a line of code, which a higher one would stretch. */ inCode?: boolean }) {
  return <Unfold class="ml-1.5"><WorkingMark working size={props.inCode ? 11 : 14} /></Unfold>;
}

function ImageLink(props: { source: string; alt?: string }) {
  const web = () => /^https?:/i.test(props.source);
  return (
    <View class="max-w-full gap-2 self-start rounded-(--radius-group) border border-border p-3">
      <View class="flex-row items-center gap-2">
        <Icon source={icons.image} muted />
        <Text class="min-w-0 shrink text-sm font-medium text-foreground">{props.alt || t("message.image")}</Text>
      </View>
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>
        {web() ? t("message.imageBlocked", { address: props.source }) : t("message.imageInvalid")}
      </Text>
      <If when={web()}>
        <View class="flex-row"><Button size="xs" label={t("message.openBrowser")} icon={icons.externalLink} onPress={() => openLink(props.source)} /></View>
      </If>
    </View>
  );
}
