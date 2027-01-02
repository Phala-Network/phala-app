// A file of a chat beside it: given by a model, or attached by the user.
import { cleanup, computed, effect, Image, List, pixelRatio, Scroll, signal, Text, untracked, View, type JSX } from "nsh";
import { Button, Icon, IconButton, icons, Segmented, Select } from "../../ui";
import { copyItem } from "../clipboard";
import { DocumentError, type ReadPdf } from "../documents/document";
import { CannotDraw, type DrawPdf, type PdfPage, type PdfPages } from "../documents/pdf-pages";
import { countText, sentences, t } from "../i18n";
import { WholePicture } from "../Picture";
import type { SaveFile } from "../save-file";
import { beginning, contentOf, type FileContent, type FileItem, MOST_TEXT, type Table } from "./file";
import type { PreviewItem } from "./find";
import { Loading, Notice, Source } from "./parts";
import { saveItem } from "./save";

/** What the platform has to open a PDF: as pages, or else its text. */
export interface FileReaders {
  drawPdf?: DrawPdf;
  readPdf?: ReadPdf;
}

export function FileActions(props: { item: FileItem; saveFile?: SaveFile }) {
  const copy = async () => copyItem({ text: new TextDecoder().decode(await props.item.load()) });
  return (
    <If when={props.item.extract === undefined} else={<IconButton ghost size="sm" label={t("attach.copyText")} icon={icons.copy} onPress={() => void copy()} />}>
      <If when={props.saveFile}>{(saveFile) => <IconButton ghost size="sm" label={t("preview.save")} icon={icons.download} onPress={() => void saveItem(props.item, saveFile())} />}</If>
    </If>
  );
}

interface FileBodyProps {
  item: FileItem;
  readers: FileReaders;
  saveFile?: SaveFile;
  /** Shows a page, a drawing, a diagram or a document as if the reply had written it. */
  made: (item: PreviewItem) => JSX.Element;
}

/** Mount a new one for another file. */
export function FileBody(props: FileBodyProps) {
  const { item, readers } = untracked(() => ({ item: props.item, readers: props.readers }));
  const content = signal<FileContent | "failed" | undefined>(undefined);
  const stopped = new AbortController();
  cleanup(() => stopped.abort());
  const load = async () => {
    content.set(undefined);
    try {
      const found = await contentOf(item, await item.load(), stopped.signal);
      if (!stopped.signal.aborted) content.set(found);
    } catch {
      if (!stopped.signal.aborted) content.set("failed");
    }
  };
  void load();
  const shown = () => { const now = content(); return now === "failed" ? undefined : now; };
  const of = <T extends FileContent["type"]>(...types: T[]) => { const now = shown(); return now && (types as string[]).includes(now.type) ? now as Extract<FileContent, { type: T }> : undefined; };
  const none = (why: Why) => <Nothing why={why} item={item} saveFile={props.saveFile} />;
  return (
    <View class="min-h-0 flex-1">
      <If when={item.above}>{(above) => <Scroll focusable role="group" accessibilityLabel={t("edit.changes")} class="max-h-[50%] shrink-0 border-b border-border" contentClass="px-4 py-3">{above()()}</Scroll>}</If>
      <If when={!content()}><Loading text={t("preview.loading")} /></If>
      <If when={content() === "failed"}>
        <View class="flex-1 items-center justify-center gap-3 px-6">
          <Text role="alert" class="max-w-sm text-center text-sm text-muted-foreground">{item.failed ?? t("file.failed")}</Text>
          <Button label={t("common.tryAgain")} icon={icons.rotateCw} onPress={() => void load()} />
        </View>
      </If>
      <If when={of("none")}>{(found) => none(found().why)}</If>
      <If when={of("picture")}>{(found) => <View class="min-h-0 flex-1 p-4"><WholePicture source={found().source} name={item.name} onError={() => content.set({ type: "none", why: "damaged" })} /></View>}</If>
      <If when={of("page", "drawing", "diagram", "document")}>
        {(found) => props.made({ kind: found().type, messageId: item.messageId, place: -1, title: item.name, source: found().text })}
      </If>
      <If when={of("table")}>{(found) => <Tables name={item.name} tables={found().tables} text={found().text} />}</If>
      <If when={of("text")}>
        {(found) => <>
          <If when={item.extract === undefined ? found().of && t(`file.${found().of!}`) : [item.extract, t("file.extract")].filter(Boolean).join(" · ")}>{(about) => <Notice text={about()} />}</If>
          <If when={found().cut}><Notice text={t("file.cut")} /></If>
          <Written name={item.name}>
            <If when={item.extract !== undefined || found().of} else={<Source text={found().text} language={found().language} />}><Prose text={found().text} /></If>
          </Written>
        </>}
      </If>
      <If when={of("pdf")}>{(found) => <Pdf name={item.name} bytes={found().bytes} readers={readers} none={none} />}</If>
    </View>
  );
}

type Why = Extract<FileContent, { type: "none" }>["why"];

/** One sentence, and the file itself. */
function Nothing(props: { why: Why; item: FileItem; saveFile?: SaveFile }) {
  const text = () => {
    const { why } = props;
    return t(why === "unpacked" || why === "phoneLimit" ? "file.large" : why === "oldOffice" ? "file.unknown" : `file.${why}`);
  };
  return (
    <View class="flex-1 items-center justify-center gap-4 px-6">
      <Icon source={icons.fileText} size={32} muted />
      <Text role="status" class="max-w-sm text-center text-sm text-muted-foreground">{text()}</Text>
      <If when={props.saveFile}>{(saveFile) => <Button label={t("file.download")} icon={icons.download} onPress={() => void saveItem(props.item, saveFile())} />}</If>
    </View>
  );
}

function Written(props: { name: string; children: JSX.Element }) {
  return <Scroll focusable role="group" accessibilityLabel={props.name} class="min-h-0 flex-1" contentClass="px-4 py-4">{props.children}</Scroll>;
}

const Prose = (props: { text: string }) => <Text class="select-text text-sm leading-normal text-foreground">{props.text}</Text>;

function Bar(props: { children: JSX.Element }) {
  return <View class="min-h-11 flex-row flex-wrap items-center gap-1 border-b border-border px-3 py-1.5">{props.children}</View>;
}

/** About what a letter takes. */
const LETTER = 7.5;
const widthOf = (rows: Table["rows"], column: number) =>
  Math.min(320, Math.max(72, 28 + LETTER * rows.slice(0, 50).reduce((most, row) => Math.max(most, row[column]?.length ?? 0), 0)));
const NUMBER = /^[-+−]?[\d.,\s]*\d\s?%?$/;

/** The first row names the columns, as it does in nearly every such file. */
function Tables(props: { name: string; tables: readonly Table[]; text?: string }) {
  const place = signal(0);
  const view = signal<"shown" | "source">("shown");
  const table = () => props.tables[place()]!;
  const columns = computed((): Column[] => {
    const { rows } = table(), sample = rows.slice(1, 50);
    const length = rows.reduce((most, row) => Math.max(most, row.length), 0);
    return Array.from({ length }, (_, column) => {
      const cells = sample.flatMap((row) => row[column] || []);
      const numbers = cells.length > 0 && cells.every((cell) => NUMBER.test(cell));
      return { title: rows[0]?.[column] ?? "", width: widthOf(rows, column), numbers };
    });
  });
  const source = () => view() === "source" && props.text !== undefined ? beginning(props.text) : undefined;
  return (
    <View class="min-h-0 flex-1">
      <If when={props.text !== undefined || props.tables.length > 1 || table().hidden}>
        <Bar>
          <If when={props.text !== undefined} else={
            <Select compact label={t("file.sheet")} value={String(place())} options={props.tables.map(({ name = "", hidden }, index) => ({ value: String(index), label: hidden ? t("file.hidden", { name }) : name || String(index + 1) }))} onChange={(value) => place.set(Number(value))} />
          }>
            <Segmented label={t("preview.view")} value={view()} onChange={view.set} options={[{ value: "shown", label: t("preview.shown") }, { value: "source", label: t("preview.source") }]} />
          </If>
        </Bar>
      </If>
      <If when={props.text === undefined}><Notice text={sentences(t("file.values"), table().formulas && t("file.formulas"), table().unsaved && t("file.unsaved"))} /></If>
      <If when={source() ? source()!.cut : table().cut}><Notice text={t("file.cut")} /></If>
      <If when={source()} else={
        <Each of={[place()]}>
          {() => (
            <View class="min-h-0 flex-1">
              <If when={table().titles?.length}><View class="gap-1 border-b border-border px-3 py-2.5">{table().titles!.map((title) => <Text class="text-sm font-semibold text-foreground">{title}</Text>)}</View></If>
              <Grid name={table().name || props.name} columns={columns()} rows={table().rows.slice(1)} />
            </View>
          )}
        </Each>
      }>
        {(written) => <Written name={props.name}><Source text={written().text} /></Written>}
      </If>
    </View>
  );
}

interface Column {
  title: string;
  width: number;
  /** All of its cells are numbers, which stand in line at their ends. */
  numbers: boolean;
}

/** So many cells are made at once, in all rows and columns of a page. */
const MOST_CELLS = 1200;
const COLUMNS_AT_ONCE = 24;

/**
 * The rows a page at a time, each of them there and in order. A list that makes rows as they come into view
 * uses its old ones again in any place, so that a screen reader gets them in a wrong order and number.
 */
function Grid(props: { name: string; columns: readonly Column[]; rows: Table["rows"] }) {
  const all = untracked(() => props.columns);
  const rowsAtOnce = Math.min(200, Math.floor(MOST_CELLS / Math.min(all.length, COLUMNS_AT_ONCE)) || 1);
  const [row, column] = [signal(0), signal(0)];
  const columns = () => all.slice(column(), column() + COLUMNS_AT_ONCE);
  const rows = () => props.rows.slice(row(), row() + rowsAtOnce);
  const room = signal(0);
  const width = () => Math.max(room(), columns().reduce((sum, { width }) => sum + width, 0));
  const cell = ({ width, numbers }: Column, last: boolean, text: string, head?: boolean) => {
    const fills = last && !numbers;
    return (
      <View role={head ? "columnheader" : "cell"} class={`h-full shrink-0 justify-center px-3 ${fills ? "flex-1" : ""}`} style={fills ? undefined : { width }}>
        <Text class={`truncate select-text ${head ? "text-xs font-medium" : "text-sm"} text-foreground ${numbers ? "text-right" : ""}`}>{text}</Text>
      </View>
    );
  };
  return (
    <View class="min-h-0 flex-1">
      <Each of={[`${row()} ${column()}`]}>
        {() => {
          const shown = untracked(columns), first = untracked(column), last = shown.length - 1;
          return (
            <View role="table" accessibilityLabel={props.name} class="min-h-0 flex-1" onLayout={({ bounds }) => room.set(bounds.size.width)}>
              <Scroll horizontal class="min-h-0 flex-1" contentStyle={{ width: width(), height: "100%" }}>
                <View role="row" class="h-8 flex-row border-b border-border bg-muted">{shown.map((each, at) => cell(each, at === last, each.title, true))}</View>
                <Scroll class="min-h-0 flex-1">
                  {untracked(rows).map((cells) => <View role="row" class="h-8 flex-row border-b border-border">{shown.map((each, at) => cell(each, at === last, cells[first + at] ?? ""))}</View>)}
                  <If when={!props.rows.length}><Text class="p-4 text-sm text-muted-foreground">{t("file.noRows")}</Text></If>
                </Scroll>
              </Scroll>
            </View>
          );
        }}
      </Each>
      <If when={props.rows.length > rowsAtOnce || all.length > COLUMNS_AT_ONCE}>
        <View class="flex-row flex-wrap items-center justify-end gap-x-4 border-t border-border px-3 py-1">
          <Turn what="columns" from={column()} size={COLUMNS_AT_ONCE} of={all.length} onTurn={column.set} />
          <Turn what="rows" from={row()} size={rowsAtOnce} of={props.rows.length} onTurn={row.set} />
        </View>
      </If>
    </View>
  );
}

/** Goes through the rows or the columns. Nothing where all are there. */
function Turn(props: { what: "rows" | "columns"; from: number; size: number; of: number; onTurn: (from: number) => void }) {
  return (
    <If when={props.of > props.size}>
      <View role="group" accessibilityLabel={t(`file.${props.what}`, { from: props.from + 1, to: Math.min(props.of, props.from + props.size), of: props.of })} class="flex-row items-center">
        <Text accessibilityLiveRegion="polite" class="pr-1 text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{t(`file.${props.what}`, { from: props.from + 1, to: Math.min(props.of, props.from + props.size), of: props.of })}</Text>
        <IconButton ghost size="sm" label={t(`file.${props.what}Before`)} icon={icons.chevronLeft} disabled={props.from === 0} onPress={() => props.onTurn(props.from - props.size)} />
        <IconButton ghost size="sm" label={t(`file.${props.what}After`)} icon={icons.chevronRight} disabled={props.from + props.size >= props.of} onPress={() => props.onTurn(props.from + props.size)} />
      </View>
    </If>
  );
}

const ZOOMS = [1, 1.5, 2, 3] as const;
/** Around a page. */
const EDGE = 12;
/** Drawn pages that are kept. */
const KEPT = 12;

function Pdf(props: { name: string; bytes: Uint8Array; readers: FileReaders; none: (why: Why) => JSX.Element }) {
  const { bytes, readers: { drawPdf, readPdf } } = untracked(() => ({ bytes: props.bytes, readers: props.readers }));
  const pages = signal<PdfPages | undefined>(undefined);
  const text = signal<{ text: string; cut: boolean } | undefined>(undefined);
  const why = signal<Why | undefined>(undefined);
  const stopped = new AbortController();
  cleanup(() => { stopped.abort(); untracked(pages)?.close(); });
  const fail = (error: unknown) => { if (!stopped.signal.aborted) why.set(error instanceof DocumentError ? error.trouble : "damaged"); };
  const readText = async () => {
    if (!readPdf) return why.set("unknown");
    // The reader takes the bytes away.
    const { pages: read, of } = await readPdf(bytes.slice(), { room: MOST_TEXT, signal: stopped.signal });
    const all = beginning(read.join("\n\n").trim());
    if (stopped.signal.aborted) return;
    if (all.text) text.set({ text: all.text, cut: all.cut || read.length < of }); else why.set("noText");
  };
  const open = async () => {
    if (!drawPdf) return readText();
    try {
      const opened = await drawPdf(bytes.slice(), stopped.signal);
      if (stopped.signal.aborted) opened.close(); else pages.set(opened);
    } catch (error) {
      if (!(error instanceof CannotDraw)) throw error;
      await readText();
    }
  };
  void open().catch(fail);
  return <>
    <If when={!pages() && !text() && !why()}><Loading text={t("preview.loading")} /></If>
    <If when={why()}>{(reason) => props.none(reason())}</If>
    <If when={text()}>
      {(found) => <>
        <Notice text={t("file.pdf")} />
        <If when={found().cut}><Notice text={t("file.cut")} /></If>
        <Written name={props.name}><Prose text={found().text} /></Written>
      </>}
    </If>
    <If when={why() ? undefined : pages()}>{(opened) => <Pages name={props.name} pages={opened()} onFail={fail} />}</If>
  </>;
}

interface Drawn extends PdfPage {
  /** In pixels of the screen. */
  width: number;
}

function Pages(props: { name: string; pages: PdfPages; onFail: (error: unknown) => void }) {
  const { pages } = props;
  const room = signal(0);
  const zoom = signal(0);
  const width = () => Math.round(Math.max(0, room() - 2 * EDGE) * ZOOMS[zoom()]!);
  const drawn = signal<ReadonlyMap<number, Drawn>>(new Map());
  const asked = new Set<string>();
  /** When it comes into view, and again in a finer one when it is made larger. */
  const need = (page: number, width: number) => {
    const wide = Math.round(width * Math.min(2, pixelRatio()));
    const key = `${page} ${wide}`;
    if (!width || asked.has(key) || (drawn().get(page)?.width ?? 0) >= wide) return;
    asked.add(key);
    void pages.draw(page, wide).then((picture) => {
      const next = new Map(drawn());
      next.delete(page);
      next.set(page, { ...picture, width: wide });
      for (const old of next.keys()) { if (next.size <= KEPT) break; next.delete(old); }
      drawn.set(next);
    }, props.onFail).finally(() => asked.delete(key));
  };
  const list = () => (
    <List each={pages.sizes.map((_, index) => index + 1)} keyExtractor={String} estimatedItemSize={Math.round(width() * (pages.sizes[0] ?? 1)) + EDGE}
      accessibilityLabel={props.name} testID="pdf" class="min-h-0 flex-1" style={{ width: width() + 2 * EDGE }} contentStyle={{ paddingVertical: EDGE, paddingHorizontal: EDGE, gap: EDGE }}>
      {(page) => <Page page={page()} of={pages.of} width={width()} height={width() * pages.sizes[page() - 1]!} drawn={drawn().get(page())} need={need} />}
    </List>
  );
  return <>
    <Bar>
      <Text class="pl-1 text-xs text-muted-foreground">{countText("extent.page", pages.of)}</Text>
      <View class="flex-1" />
      <IconButton ghost size="sm" label={t("file.smaller")} icon={icons.minus} disabled={zoom() === 0} onPress={() => zoom.set(zoom() - 1)} />
      <Text accessibilityLiveRegion="polite" class="min-w-10 text-center text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${ZOOMS[zoom()]! * 100}%`}</Text>
      <IconButton ghost size="sm" label={t("file.larger")} icon={icons.plus} disabled={zoom() === ZOOMS.length - 1} onPress={() => zoom.set(zoom() + 1)} />
    </Bar>
    <If when={pages.of > pages.sizes.length}><Notice text={t("file.pages", { count: pages.sizes.length, of: pages.of })} /></If>
    <View class="min-h-0 flex-1 bg-muted" onLayout={({ bounds }) => room.set(bounds.size.width)}>
      <If when={room()}>
        <If when={zoom() === 0} else={<Scroll horizontal class="min-h-0 flex-1">{list()}</Scroll>}>{list()}</If>
      </If>
    </View>
  </>;
}

function Page(props: { page: number; of: number; width: number; height: number; drawn?: Drawn; need: (page: number, width: number) => void }) {
  effect(() => { const { page, width } = props; untracked(() => props.need(page, width)); });
  const label = () => t("file.page", { page: props.page, of: props.of });
  return (
    // Paper is white, also in the dark.
    <View class="items-center justify-center border border-border bg-white" style={{ width: props.width, height: props.height }}>
      <If when={props.drawn?.source} else={
        <Text class="px-4 text-center text-xs text-neutral-500">{props.drawn ? t("file.pageFailed", { page: props.page }) : label()}</Text>
      }>
        {(source) => <Image src={source()} role="image" accessibilityLabel={[label(), props.drawn!.missing && t("file.missing"), props.drawn!.text, props.drawn!.more && t("file.more")].filter(Boolean).join(". ")} fadeDuration={0} style={{ width: "100%", height: "100%" }} />}
      </If>
      <If when={props.drawn?.source && props.drawn.missing}>
        <View class="absolute inset-x-0 top-0 flex-row items-center gap-2 bg-neutral-900 px-3 py-2">
          <Icon source={icons.triangleAlert} size={14} color="#ffffff" />
          <Text role="status" class="min-w-0 flex-1 text-xs leading-4 text-white">{t("file.missing")}</Text>
        </View>
      </If>
    </View>
  );
}
