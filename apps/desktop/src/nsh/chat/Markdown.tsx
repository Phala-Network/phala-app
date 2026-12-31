import { cleanup, Clipboard, effect, platform, signal, Text, untracked, View, type JSX } from "nsh";
import { TextView, type TextViewCodeBlock, type TextViewProps, type TextViewRef, type TextViewTable } from "nsh/base";
import { ActionMenu, Button, Icon, IconButton, icons, LIT_QUIET } from "../ui";
import { notify } from "../ui/Notifications";
import { copyItem } from "./clipboard";
import { citeSources, displayMath } from "./engine/markdown";
import type { Source } from "./engine/types";
import type { Found } from "./find";
import { tableHtml, toCsv, toTsv } from "./formats";
import { t } from "./i18n";
import { openLink } from "./open-link";
import type { SaveFile } from "./save-file";

const FOLD_OVER = 40;
const FOLDED = 20;
const BEFORE = 5;
const COLORED = 200;
/** The least width of a table's column. NSH takes half of the longest text, so that one column can fill a phone. */
const COLUMN = 136;

/**
 * NSH colors a block in one go when it first shows, for 10 to 20 ms with a dozen
 * lines and more on a slow device, which a moving page shows as a jerk. So a block
 * that comes into view meanwhile is plain, and gets its colors once the page rests.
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

/**
 * In a browser NSH reads the rules of a language when it first colors it, all at
 * once: half a second for TypeScript, and seconds on a slow phone. So a language
 * that is new here gets its colors once the reply has ended, not while its text flows.
 */
const languages = new Set<string>();
const RESTED = 400;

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

/**
 * A reply's Markdown. Remote images are never loaded: the request alone would
 * tell their host who reads the reply, and a prompt could smuggle text out in
 * the address. The address shows instead, and opens only when the user asks.
 */
export function Markdown(props: { text: string; /** What its `[n]` may mean. */ sources?: readonly Source[]; streaming: boolean; /** Absent for a reply seen while it was written: what is on the page stays. */ folds?: CodeFolds; saveFile?: SaveFile; found?: Found }): JSX.Element {
  return (
    <FoundText
      found={props.found}
      selectable
      renderCodeBlock={(block) => <CodeBlock block={block} flowing={props.streaming} writing={props.streaming && props.text.trimEnd().endsWith(block.code)} folds={props.folds} />}
      // NSH 0.10 cannot hand out a table with a match in it ("Inline::SearchMatch cannot be serialized"). The room of the menu stays.
      renderTableActions={props.found ? undefined : (table) => <TableMenu table={table} saveFile={props.saveFile} />}
      onLinkPress={({ url }) => openLink(url)}
      markdown={citeSources(displayMath(props.text), props.sources ?? [])}
      options={{ streaming: props.streaming }}
      streamingCaret={props.streaming ? <Caret /> : undefined}
      renderImage={(image) => <ImageLink source={image.src} alt={image.alt} />}
      class="gap-3 text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground"
      classes={{
        heading1: "text-xl leading-7",
        heading2: "text-lg leading-7",
        heading3: "text-base leading-6",
        link: "text-success",
        // The gap after a bullet or number is as in other chats: NSH's own is half of it.
        listMarker: "mr-1.5",
        // A done task is ticked and dim, not struck out as if it were deleted.
        listItemContent: "ml-1.5 no-underline",
        // Without columns of its own the grid makes all alike. Only lines between the rows.
        tableGrid: `min-w-0 grid-cols-none auto-cols-[minmax(${COLUMN}px,auto)] border-l-0 border-t-0`,
        tableHead: "bg-transparent",
        tableCell: "border-r-0",
        table: props.found ? "pt-7 pointer-coarse:pt-(--touch)" : undefined,
      }}
    />
  );
}

/** Code under a line with its language, if it names one, and the button that copies it. */
function CodeBlock(props: { block: TextViewCodeBlock; /** Whether its reply is being written. */ flowing: boolean; /** It is made anew with each change, so a press on its button would be lost. */ writing: boolean; folds?: CodeFolds }) {
  const { code, language } = props.block;
  const lines = code.split("\n");
  const long = Boolean(props.folds) && lines.length > FOLD_OVER;
  const open = () => !long || Boolean(props.folds?.isOpen(code));
  /** A folded block starts at the line looked for, with a few before it. */
  const from = () => Math.max(0, Math.min((props.folds?.found(code) ?? 0) - BEFORE, lines.length - FOLDED));
  const isNew = platform.os === "web" && Boolean(language) && !languages.has(language!);
  const moving = () => Boolean(props.folds?.moving()) || (isNew && props.flowing);
  const colored = signal(untracked(() => !moving()));
  if (!untracked(colored)) {
    const color = () => colored.set(true);
    uncolored.add(color);
    cleanup(() => uncolored.delete(color));
    effect(() => {
      if (moving()) return;
      const rested = setTimeout(() => colorNext(() => !untracked(moving)), isNew ? RESTED : 0);
      cleanup(() => clearTimeout(rested));
    });
  }
  const shown = () => !colored() || (lines.length > COLORED && open()) ? undefined : language;
  effect(() => { const name = shown(); if (name) languages.add(name); });
  const copied = signal(false);
  const copy = async () => {
    await Clipboard.writeText(code);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };
  return (
    <View class="gap-2">
      <View class="overflow-hidden rounded-(--radius-code) border border-border bg-muted">
        <View class="flex-row items-center justify-between pl-4 pr-1 pt-1">
          <Text class="min-w-0 shrink truncate text-xs text-muted-foreground">{language}</Text>
          <IconButton ghost size="xs" label={copied() ? t("common.copied") : t("message.copyCode")} icon={copied() ? icons.check : icons.copy} disabled={props.writing} onPress={() => void copy()} />
        </View>
        <TextView
          selectable
          codeBlockLanguageLabel={false}
          document={{ blocks: [{
            type: "codeBlock", ...props.block, code: open() ? code : lines.slice(from(), from() + FOLDED).join("\n"),
            language: shown(),
          }] }}
          classes={{ codeBlock: "rounded-none border-0 bg-transparent" }}
        />
      </View>
      <If when={long}>
        <View class="flex-row">
          <Button size="xs" variant="ghost" icon={open() ? icons.chevronUp : icons.chevronDown} label={open() ? t("message.codeLess") : t("message.codeAll", { count: lines.length })} onPress={() => props.folds?.toggle(code)} />
        </View>
      </If>
    </View>
  );
}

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
      <ActionMenu align="end" label={t("table.options")} class={`size-7 pointer-coarse:size-(--touch) items-center justify-center rounded-(--radius-icon) ${LIT_QUIET} focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground/8`}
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

export function Caret() {
  return <View class="ml-0.5 h-4 w-1.5 animate-pulse rounded-sm bg-muted-foreground motion-reduce:animate-none" />;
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
