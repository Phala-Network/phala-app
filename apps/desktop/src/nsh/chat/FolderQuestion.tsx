// What the user is asked before a step writes in a folder. Models wrote all of it, so it is shown as it is, to its end, and as text alone.
import { announce, cleanup, effect, Scroll, signal, Text, untracked, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Icon, icons, ReleaseButton } from "../ui";
import type { Document } from "./engine/folder-create";
import { hiddenIn, marked, shownPath } from "./engine/hidden";
import { countText, sentences, t } from "./i18n";
import { MovePairs } from "./MovePairs";
import { changeSize, FolderChange, hiddenCount } from "./package/folder-edit-ui";
import type { ChatStore } from "./store";

const columnsOf = (rows: readonly (readonly string[])[]) => rows.reduce((most, row) => Math.max(most, row.length), 0);

/** In lines, or in rows and columns. */
export const sizeOf = ({ content = "", rows }: Document) => rows
  ? `${countText("create.rows", rows.length)} · ${countText("create.columns", columnsOf(rows))}`
  : countText("create.lines", content ? content.replace(/\n$/, "").split("\n").length : 0);

/** What the folder is allowed for from now on, if it was allowed for less. */
const upgradeOf = ({ upgrade }: { upgrade?: "move" | "change" | "create" }) => upgrade
  && (upgrade === "move" ? sentences(t("move.upgrade"), t("folder.noticeMove")) : t(upgrade === "change" ? "edit.upgradeChange" : "edit.upgradeCreate"));

/** The question of the open chat, above its message box. A run asks one at a time. */
export function FolderQuestion(props: { store: ChatStore; onDone: () => void }) {
  const { store } = props;
  const asked = () => store.folderWriter()?.questions().find(({ chat }) => chat === store.selected().id);
  return (
    <Each of={asked() ? [asked()!] : []} key={({ step }) => step}>
      {(question) => {
        const whole = signal(false);
        /** What is to be written, as it stands on the screen. */
        let part: ViewRef | undefined;
        /** The last file of a plan. */
        let end: ViewRef | undefined;
        /** Tabs are marked too, but are nothing to wonder about. */
        const hidden = () => {
          const { path, change, content = "", rows = [], invisible = [], cellInvisible = [], moves = [] } = question();
          const tabs = (text: string, places: readonly number[]) => places.filter((at) => text[at] !== "\t").length;
          return [path, ...moves.flatMap(({ from, to }) => [from, to])].reduce((sum, name) => sum + tabs(name, hiddenIn(name)), 0) + (change ? hiddenCount(change) : 0) + tabs(content, invisible) + rows.reduce((sum, row, y) => sum + row.reduce((some, cell, x) => some + tabs(cell, cellInvisible[y]?.[x] ?? []), 0), 0);
        };
        return (
          <StepQuestion title={question().moves ? countText("move.title", question().moves!.length) : t(question().change ? "edit.title" : "create.title")} folder={store.folders?.trusted().find(({ id }) => id === question().grant)} path={question().path} whole={whole()} part={() => part} end={question().moves && (() => end)} upgrade={upgradeOf(question())}
            about={[...question().change ? [t("edit.line", { line: question().change!.line }), changeSize(question().change!), !question().after && t("edit.removes")] : [question().moves ? countText("move.files", question().moves!.length) : sizeOf(question())], hidden() && countText("create.hidden", hidden())].filter(Boolean).join(" · ")}
            onAllow={() => { question().allow(); props.onDone(); }} onDeny={() => { question().deny(); props.onDone(); }}>
            <If when={question().moves}>{(moves) => <Moves of={moves()} part={(view) => { part = view; }} end={(view) => { end = view; }} onWhole={whole.set} />}</If>
            <If when={question().change} else={<If when={!question().moves}>
              <View ref={(view) => { part = view; }}>
                <If when={question().rows} else={<Plain text={marked(question().content ?? "")} onWhole={whole.set} />}>
                  <Cells of={question()} onWhole={whole.set} />
                </If>
              </View>
            </If>}>{(change) => <Changed of={change()} part={(view) => { part = view; }} onWhole={whole.set} />}</If>
          </StepQuestion>
        );
      }}
    </Each>
  );
}

/** So long a new question takes no Allow, as browsers do: a second press may be meant for the one before it. */
const SETTLES = 500;
/** So much of what is written is in view at least, or all of it or of its frame where that is less: of a change, what goes and the beginning of what comes. */
const IN_VIEW = 96;
/** How often that is looked at: what stands around the question may move it. */
const LOOKS = 250;

/** One step that waits for the user: where it writes, and as children what. Nothing of it takes the focus. Where the folder is not known, it cannot be allowed. */
function StepQuestion(props: { title: string; folder?: { name: string; path: string }; /** Of the one file, where it is one. */ path: string; about: string; /** What Allow permits from now on, besides this step. */ upgrade?: string; /** Whether all of it is there to be read now. */ whole: boolean; /** Where that stands. */ part: () => ViewRef | undefined; /** What has to have been in view once, at its end, of a list that is longer than its frame. */ end?: () => ViewRef | undefined; onAllow: () => void; onDeny: () => void; children: JSX.Element }) {
  const settled = signal(false);
  const timer = setTimeout(() => settled.set(true), SETTLES);
  const seen = signal(false);
  let frame: ViewRef | undefined;
  let there = true;
  let ended = !props.end;
  const look = async () => {
    const [box, part, last] = await Promise.all([frame?.measure(), props.part()?.measure(), props.end?.()?.measure()]);
    const high = part?.bounds.size.height ?? 0;
    // Zoomed in with two fingers, a browser shows a part of the page, and only the page around the app knows which.
    const page = globalThis.window?.parent?.visualViewport;
    const top = page?.offsetTop ?? 0;
    const from = Math.max(top, box?.pagePosition.y ?? 0);
    const to = Math.min(top + (page?.height ?? windowSize().height), box ? box.pagePosition.y + box.bounds.size.height : 0);
    // Sums of fractions may miss by less than a pixel.
    const end = last?.bounds.size.height ? last.pagePosition.y + last.bounds.size.height : 0;
    ended ||= end > from && end < to + 1;
    const isSeen = ended && Boolean(box && part && high)
      && Math.min(to, part!.pagePosition.y + high) - Math.max(from, part!.pagePosition.y) > Math.min(high, IN_VIEW, box!.bounds.size.height) - 1;
    if (there) seen.set(isSeen);
    return isSeen;
  };
  const looks = setInterval(() => void look(), LOOKS);
  cleanup(() => { there = false; clearTimeout(timer); clearInterval(looks); });
  const path = () => shownPath(props.path) || props.about;
  // It may have been moved out of view since the last look.
  const allow = async () => { if (await look() && there) props.onAllow(); };
  untracked(() => announce(`${props.title} ${path()}`));
  return (
    <View role="group" accessibilityLabel={`${props.title} ${path()}`} testID="folder-question"
      class="shrink-0 cursor-default gap-2 rounded-(--radius-composer) bg-muted py-3">
      <Text role="header" accessibilityLevel={2} class="px-4 text-sm font-medium text-foreground">{props.title}</Text>
      <Scroll ref={(view: ViewRef) => { frame = view; }} onScroll={() => void look()} focusable role="group" accessibilityLabel={path()} class="shrink focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" contentClass="gap-3 px-4" style={{ maxHeight: Math.round(windowSize().height * 0.4) }}>
        <View class="gap-1">
          <If when={props.folder}>{(folder) => <Place icon={icons.folder} text={`${shownPath(folder().name)} · ${shownPath(folder().path)}`} />}</If>
          <If when={props.path}><Place icon={icons.fileText} text={path()} strong /></If>
          <Text class="text-xs leading-4 text-muted-foreground">{props.about}</Text>
        </View>
        <If when={props.upgrade}>{(more) => <Text class="text-sm text-foreground">{more()}</Text>}</If>
        {props.children}
      </Scroll>
      <View class="flex-row items-center justify-end gap-2 px-4">
        <If when={settled() && props.whole && !seen()}><Text class="min-w-0 flex-1 text-xs text-muted-foreground">{t(props.end ? "move.see" : "edit.see")}</Text></If>
        <ReleaseButton label={t("create.deny")} onPress={props.onDeny} />
        <ReleaseButton variant="primary" label={t("folder.allow")} disabled={!settled() || !props.whole || !props.folder || !seen()} onPress={() => void allow()} />
      </View>
    </View>
  );
}

function Place(props: { icon: typeof icons.folder; text: string; strong?: boolean }) {
  return (
    <View class="flex-row items-start gap-2">
      <View class="h-5 justify-center"><Icon source={props.icon} size={14} muted /></View>
      <Text class={`min-w-0 flex-1 select-text text-sm leading-5 ${props.strong ? "font-medium text-foreground" : "text-muted-foreground"}`}>{props.text}</Text>
    </View>
  );
}

export const WRITTEN = "min-w-0 select-text font-mono text-xs leading-5 text-foreground";
export const BOX = "overflow-hidden rounded-(--radius-group) border border-border bg-background";

/** A text as it will be written, Markdown too: shown as it looks, it would hide comments and where links lead. */
function Plain(props: { text: string; onWhole: (is: boolean) => void }) {
  untracked(() => props.onWhole(true));
  return <View class={`${BOX} px-3 py-2`}><Text testID="written" class={WRITTEN}>{props.text}</Text></View>;
}

function Changed(props: { of: NonNullable<Document["change"]>; part: (view: ViewRef) => void; onWhole: (is: boolean) => void }) {
  untracked(() => props.onWhole(true));
  return <FolderChange of={props.of} part={props.part} />;
}

/** Every file of a plan, as one decision is made for all of them. */
function Moves(props: { of: NonNullable<Document["moves"]>; part: (view: ViewRef) => void; end: (view: ViewRef) => void; onWhole: (is: boolean) => void }) {
  untracked(() => props.onWhole(true));
  return (
    <>
      <Text class="text-sm text-foreground">{t("move.close")}</Text>
      <View ref={props.part} class={`${BOX} px-3`}><MovePairs of={props.of} end={props.end} /></View>
    </>
  );
}

/** The least width of a column. With more of them than have room each cell has a line of its own, so that none waits at the side. */
const COLUMN = 80;
/** So many cells are made in one frame. */
const AT_ONCE = 400;

/** A table as it will be written, to its last cell. */
function Cells(props: { of: Document; onWhole: (is: boolean) => void }) {
  const { rows = [], numeric } = untracked(() => props.of);
  const columns = columnsOf(rows);
  const room = signal(0);
  const beside = () => columns * COLUMN <= room();
  // Without room nothing of it shows.
  effect(() => { if (!room()) untracked(() => props.onWhole(false)); });
  /** Rows, or the cells by themselves. */
  const parts = () => {
    const all = beside() ? rows.map((_, row) => ({ row, column: -1 })) : rows.flatMap((cells, row) => cells.map((_, column) => ({ row, column })));
    const size = beside() ? Math.max(1, Math.floor(AT_ONCE / columns)) : AT_ONCE;
    return Array.from({ length: Math.ceil(all.length / size) }, (_, part) => all.slice(part * size, (part + 1) * size));
  };
  const isNumber = (row: number, column: number) => Boolean(numeric?.[row]?.includes(column));
  const Cell = (own: { row: number; column: number }) => (
    <Text class={`${WRITTEN} ${isNumber(own.row, own.column) ? "text-right" : ""}`}>{marked(rows[own.row]![own.column] ?? "").replaceAll("\n", "↵\n")}</Text>
  );
  return (
    <View class={BOX} onLayout={({ bounds }) => room.set(bounds.size.width)}>
      <Each of={room() ? [beside()] : []}>
        {(beside) => {
          const all = untracked(parts);
          const shown = signal(1);
          effect(() => {
            // Another layout begins again from its first part.
            const isWhole = shown() >= all.length;
            untracked(() => props.onWhole(isWhole));
            if (isWhole) return;
            const frame = requestAnimationFrame(() => shown.set(shown() + 1));
            return () => cancelAnimationFrame(frame);
          });
          return (
            <View role={untracked(beside) ? "table" : "group"} accessibilityLabel={t("create.table")}>
              <Each of={all.slice(0, shown())} key="index">
                {(part) => <>{untracked(part).map(({ row, column }) => column < 0 ? (
                  <View role="row" class={`flex-row ${row ? "border-t border-border" : ""}`}>
                    {Array.from({ length: columns }, (_, at) => (
                      <View role="cell" accessibilityLabel={isNumber(row, at) ? t("create.number", { value: rows[row]![at]! }) : undefined} class={`min-w-0 flex-1 basis-0 px-3 py-1.5 ${at ? "border-l border-border" : ""}`}><Cell row={row} column={at} /></View>
                    ))}
                  </View>
                ) : (
                  <View class={`gap-0.5 px-3 py-1.5 ${row || column ? "border-t" : ""} ${column ? "border-border" : "border-input"}`}>
                    <Text class="text-xs text-muted-foreground">{t(isNumber(row, column) ? "create.numberAt" : "create.cellAt", { row: row + 1, column: column + 1 })}</Text>
                    <Cell row={row} column={column} />
                  </View>
                ))}</>}
              </Each>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
