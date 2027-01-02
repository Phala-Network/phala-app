// What a reply made, beside the chat or in a sheet over it: a page, a drawing, a
// diagram or a document, its source, and its earlier versions in the same chat.
import { colorScheme, Scroll, signal, Text, View, windowSize, type JSX, type ViewRef } from "nsh";
import { titleBar } from "nsh/desktop";
import { ActionMenu, Button, Icon, IconButton, icons, isLow, LIT, PressTarget, Segmented, SheetFrame, type IconSource } from "../../ui";
import { notify } from "../../ui/Notifications";
import { formatBytes } from "../attachments";
import { copyDocument, copyItem } from "../clipboard";
import type { Message } from "../engine/types";
import { t } from "../i18n";
import { Markdown } from "../Markdown";
import { type SaveFile, savedName } from "../save-file";
import { DocumentEditor, documentTitle, saveActions } from "../package/documents-ui";
import { MORE } from "../ConversationMenu";
import type { EditorFocus, WrittenItem } from "./DocumentEditor";
import { fileName, hasScripts, itemsOf, needsOthers, type PreviewItem, type PreviewKind, replacesCode, sameItem, tooLarge, versionsOfItem } from "./find";
import type { FileItem } from "./file";
import { Bar, FileActions, FileBody, type FileReaders } from "./FileView";
import { canRun, Frame } from "./Frame";
import { Reading } from "./Reading";
import { shortName } from "./name";
import { Notice, Source } from "./parts";

/** From this width there is room for the chats, the chat and a preview. */
const BESIDE = 1080;
export const isBeside = () => windowSize().width >= BESIDE;
/** Up to this width it takes the whole screen. */
const NARROW = 768;
const LANGUAGE: Record<PreviewKind, string> = { page: "html", drawing: "xml", diagram: "", document: "markdown", reading: "" };
const ICON: Record<PreviewKind, IconSource> = { page: icons.globe, drawing: icons.image, diagram: icons.network, document: icons.fileText, reading: icons.link };

const nameOf = (item: PreviewItem) => item.title ?? t(`preview.${item.kind}`);
/** For a screen reader: the content chooses its title, so what the app calls it comes first. */
const headingOf = (item: PreviewItem) => t("preview.region", { title: nameOf(item) });

export type Opened = PreviewItem | FileItem | WrittenItem;
const nameOfWritten = ({ pen }: WrittenItem) => documentTitle(pen.current().value);
/** In one line of a phone. Elsewhere it is cut where the room ends. */
const shortTitle = (title: string) => windowSize().width < NARROW && title.length > 22 ? `${[...title].slice(0, 20).join("").trimEnd()}…` : title;
const iconOf = (item: Opened) => item.kind === "file" || item.kind === "written" ? icons.fileText : ICON[item.kind];
const titleOf = (item: Opened) => item.kind === "written" ? shortTitle(nameOfWritten(item)) : item.kind === "file" ? shortName(item.name, windowSize().width < NARROW ? 26 : 48) : nameOf(item);
/** In full, whatever there is room for. */
const regionOf = (item: Opened) => item.kind === "written" ? t("document.region", { title: nameOfWritten(item) }) : item.kind === "file" ? t("preview.region", { title: item.name }) : headingOf(item);
const aboutOf = (item: Opened) => item.kind === "file" ? item.about ?? (item.size === undefined ? undefined : formatBytes(item.size)) : undefined;

/** Opens what a reply made. */
export function PreviewCard(props: { item: PreviewItem; onOpen: (item: PreviewItem) => void }) {
  return (
    <PressTarget accessibilityLabel={t("preview.open", { title: nameOf(props.item) })} onPress={() => props.onOpen(props.item)}
      class={`min-h-(--touch) max-w-full self-start flex-row items-center gap-2.5 rounded-(--radius-chip) bg-muted px-3 py-1.5 ${LIT}`}>
      <Icon source={ICON[props.item.kind]} size={20} muted />
      <View class="min-w-0 shrink">
        <Text class="truncate text-sm font-medium text-foreground">{nameOf(props.item)}</Text>
        <Text class="text-xs text-muted-foreground">{props.item.title ? t(`preview.${props.item.kind}`) : t("preview.shown")}</Text>
      </View>
      <Icon source={icons.chevronRight} size={14} muted />
    </PressTarget>
  );
}

/** Below a reply: for what has no card in place of its code. */
export function PreviewCards(props: { message: Message; onOpen: (item: PreviewItem) => void }) {
  const items = () => itemsOf(props.message).filter((item) => !replacesCode(item));
  return (
    <If when={items().length}>
      <View class="flex-row flex-wrap gap-2">
        <Each of={items()} key={({ place }) => place}>{(item) => <PreviewCard item={item()} onOpen={props.onOpen} />}</Each>
      </View>
    </If>
  );
}

interface PreviewProps {
  item: PreviewItem;
  /** The chat as it is shown. */
  messages: readonly Message[];
  saveFile?: SaveFile;
  onItem: (item: PreviewItem) => void;
  /** Opens a copy of a document to write in, where that can be done. */
  onWrite?: (item: PreviewItem) => void;
}

interface Versions {
  /** From 0. */
  index: number;
  count: number;
  go: (index: number) => void;
}

interface WithPreviewProps extends Omit<PreviewProps, "item"> {
  item?: Opened;
  /** Of a file that the chat has several versions of, and how to open another one. */
  versions?: Versions;
  readers: FileReaders;
  onClose: () => void;
  children: JSX.Element;
}

/** The chat, with the preview beside it where there is room and in a sheet elsewhere. */
export function WithPreview(props: WithPreviewProps) {
  const narrow = () => windowSize().width < NARROW;
  const fills = () => narrow() || isLow();
  const made = () => props.item?.kind === "file" || props.item?.kind === "written" ? undefined : props.item;
  const file = () => props.item?.kind === "file" ? props.item : undefined;
  const written = () => props.item?.kind === "written" ? props.item : undefined;
  const focused: EditorFocus = new WeakMap();
  const focusClose = () => { const item = written(); return !item || !focused.has(item.pen); };
  const actions = () => <>
    <If when={made()}>{(item) => <Actions item={item()} saveFile={props.saveFile} onWrite={props.onWrite} />}</If>
    <If when={file()}>{(item) => <FileActions item={item()} saveFile={props.saveFile} />}</If>
    <If when={written()}>{(item) => <WrittenActions item={item()} saveFile={props.saveFile} />}</If>
  </>;
  const body = () => <>
    <If when={made()}>{(item) => <If when={item().kind === "reading"} else={<Body messages={props.messages} saveFile={props.saveFile} onItem={props.onItem} item={item()} />}><Reading item={item()} /></If>}</If>
    <If when={file() ? props.versions : undefined}>{(versions) => <Bar><Text class="pl-1 text-xs text-muted-foreground">{t(versions().index === versions().count - 1 ? "file.isNewest" : "file.isEarlier")}</Text><View class="flex-1" /><VersionButtons {...versions()} /></Bar>}</If>
    <Each of={file() ? [file()!] : []} key={({ messageId, id }) => `${messageId} ${id}`}>
      {(item) => (
        <FileBody item={item()} readers={props.readers} saveFile={props.saveFile}
          // It has no other versions in the chat.
          made={(part) => <Body messages={[]} saveFile={props.saveFile} onItem={() => {}} item={part} />} />
      )}
    </Each>
    <Each of={written() ? [written()!] : []} key={({ pen }) => pen}>{(item) => <DocumentEditor {...item()} focused={focused} onClose={props.onClose} />}</Each>
  </>;
  return (
    <View class="min-h-0 flex-1 flex-row">
      <View class="min-w-0 flex-1">{props.children}</View>
      <If when={props.item}>
        {(item) => (
          <If when={isBeside()} else={
            <SheetFrame open autoFocusClose={focusClose()} full={narrow()} title={regionOf(item())} heading={titleOf(item())} description={aboutOf(item())} mark={<Icon source={iconOf(item())} muted />} actions={actions()} onClose={props.onClose}>
              <View class="min-h-0" classList={{ "flex-1": fills(), shrink: !fills() }} style={{ height: fills() ? undefined : Math.round(windowSize().height * 0.75) }}>
                {body()}
              </View>
            </SheetFrame>
          }>
            <View role="region" accessibilityLabel={regionOf(item())} class="w-[42%] border-l border-border bg-background">
              <Heading item={item()} autoFocusClose={focusClose()} actions={actions()} onClose={props.onClose} />
              {body()}
            </View>
          </If>
        )}
      </If>
    </View>
  );
}

function Heading(props: { item: Opened; autoFocusClose: boolean; actions: JSX.Element; onClose: () => void }) {
  let close: ViewRef | undefined;
  // For a keyboard and a screen reader the preview begins here.
  requestAnimationFrame(() => { if (props.autoFocusClose) close?.focus(); });
  return (
    <View desktop={{ windowDrag: true }} class="h-(--height-bar) flex-row items-center gap-1 pl-5" style={{ paddingRight: titleBar().right + 14 }}>
      <Icon source={iconOf(props.item)} muted />
      <View class="ml-1 min-w-0 flex-1 flex-row items-baseline gap-2">
        <Text role="header" accessibilityLevel={2} accessibilityLabel={regionOf(props.item)} class="min-w-0 shrink truncate text-sm font-medium text-foreground">{titleOf(props.item)}</Text>
        <If when={aboutOf(props.item)}>{(about) => <Text class="text-xs text-muted-foreground">{about()}</Text>}</If>
      </View>
      {props.actions}
      <IconButton ref={(button) => { close = button; }} ghost label={t(props.item.kind === "written" ? "document.close" : "preview.close")} icon={icons.x} onPress={props.onClose} />
    </View>
  );
}

function WrittenActions(props: { item: WrittenItem; saveFile?: SaveFile }) {
  const value = () => props.item.pen.current().value;
  return <>
    <IconButton ghost size="sm" label={t("document.copy")} icon={icons.copy} onPress={() => copyDocument(value().text)} />
    <If when={props.saveFile}>{(saveFile) => <ActionMenu align="end" label={t("preview.save")} sections={[{ actions: saveActions(saveFile(), value) }]} class={MORE}><Icon source={icons.download} /></ActionMenu>}</If>
  </>;
}

/** What can be done with it, whichever way it is looked at. */
function Actions(props: { item: PreviewItem; saveFile?: SaveFile; onWrite?: (item: PreviewItem) => void }) {
  const save = async (saveFile: SaveFile) => {
    const { item } = props;
    try {
      await saveFile(savedName(fileName(item, t(`preview.${item.kind}`))), item.source);
      if (item.kind !== "document" && item.kind !== "reading" && hasScripts(item.source)) notify(t("preview.savedScripts"), "neutral");
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
  return <>
    <If when={props.item.kind === "document" ? props.onWrite : undefined}>{(write) => <IconButton ghost size="sm" label={t("document.write")} icon={icons.pencil} onPress={() => write()(props.item)} />}</If>
    <IconButton ghost size="sm" label={t("preview.copySource")} icon={icons.copy} onPress={() => void copyItem({ text: props.item.source })} />
    <If when={props.saveFile}>{(saveFile) => <IconButton ghost size="sm" label={t("preview.save")} icon={icons.download} onPress={() => void save(saveFile())} />}</If>
  </>;
}

function VersionButtons(props: Versions) {
  return (
    <View role="group" accessibilityLabel={t("preview.version", { index: props.index + 1, count: props.count })} class="flex-row items-center">
      <IconButton ghost size="sm" label={t("preview.earlier")} icon={icons.chevronLeft} disabled={props.index === 0} onPress={() => props.go(props.index - 1)} />
      <Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${props.index + 1}/${props.count}`}</Text>
      <IconButton ghost size="sm" label={t("preview.later")} icon={icons.chevronRight} disabled={props.index === props.count - 1} onPress={() => props.go(props.index + 1)} />
    </View>
  );
}

function Body(props: PreviewProps) {
  const view = signal<"shown" | "source">("shown");
  const unavailable = signal<"unavailable" | "unloaded" | undefined>(undefined);
  const runs = signal(false);
  void canRun().then((can) => runs.set(can));
  /** The item whose scripts the user started. Another version starts still again. */
  const started = signal<PreviewItem | undefined>(undefined);
  const running = () => { const item = started(); return Boolean(item && sameItem(item, props.item)); };
  const versions = () => versionsOfItem(props.messages, props.item);
  const index = () => versions().findIndex((item) => sameItem(item, props.item));
  const go = (to: number) => { const item = versions()[to]; if (item) { started.set(undefined); props.onItem(item); } };
  const framed = () => props.item.kind !== "document";
  const onlySource = () => {
    const why = tooLarge(props.item) ? "large" : framed() ? unavailable() : undefined;
    return why && t(`preview.${why}`);
  };
  const source = () => view() === "source" || onlySource() !== undefined;
  const scripted = () => props.item.kind === "page" && hasScripts(props.item.source);
  return (
    <View class="min-h-0 flex-1">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-border px-3 py-1.5">
        <Segmented label={t("preview.view")} value={source() ? "source" : "shown"} disabled={onlySource() !== undefined} onChange={view.set}
          options={[{ value: "shown", label: t("preview.shown") }, { value: "source", label: t("preview.source") }]} />
        <View class="flex-1" />
        <If when={versions().length > 1}>
          <VersionButtons index={index()} count={versions().length} go={go} />
        </If>
      </View>
      <If when={onlySource()}>{(why) => <Notice text={why()} />}</If>
      <If when={!source()}>
        <If when={scripted()}>
          <Notice text={t(running() ? "preview.running" : runs() ? "preview.scripts" : "preview.scriptsNever")}>
            <If when={runs()}>
              <Button size="xs" label={t(running() ? "preview.stop" : "preview.run")} onPress={() => started.set(running() ? undefined : props.item)} />
            </If>
          </Notice>
        </If>
        <If when={props.item.kind === "page" && needsOthers(props.item.source)}><Notice text={t("preview.others")} /></If>
      </If>
      <If when={source() || !framed()} else={
        <Each of={[`${props.item.messageId} ${props.item.place} ${running()} ${props.item.kind === "diagram" && colorScheme()}`]}>
          {() => <Frame item={props.item} label={nameOf(props.item)} running={running()} onUnavailable={unavailable.set} />}
        </Each>
      }>
        <Scroll focusable role="group" accessibilityLabel={nameOf(props.item)} class="min-h-0 flex-1" contentClass="px-4 py-4">
          <If when={source()} else={<Markdown text={props.item.source} streaming={false} saveFile={props.saveFile} />}>
            <Source text={props.item.source} language={LANGUAGE[props.item.kind]} />
          </If>
        </Scroll>
      </If>
    </View>
  );
}
