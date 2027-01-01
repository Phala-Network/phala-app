// What a reply made, beside the chat or in a sheet over it: a page, a drawing, a
// diagram or a document, its source, and its earlier versions in the same chat.
import { colorScheme, Scroll, signal, Text, View, windowSize, type JSX, type ViewRef } from "nsh";
import { TextView } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { Button, Icon, IconButton, icons, isLow, LIT, PressTarget, Segmented, SheetFrame, type IconSource } from "../../ui";
import { notify } from "../../ui/Notifications";
import { copyItem } from "../clipboard";
import { colorCode } from "../code-colors";
import type { Message } from "../engine/types";
import { t } from "../i18n";
import { Markdown } from "../Markdown";
import { type SaveFile, savedName } from "../save-file";
import { fileName, hasScripts, itemsOf, needsOthers, type PreviewItem, type PreviewKind, replacesCode, sameItem, tooLarge, versionsOfItem } from "./find";
import { canRun, Frame } from "./Frame";
import { Reading } from "./Reading";

/** From this width there is room for the chats, the chat and a preview. */
const BESIDE = 1080;
/** Coloring takes long for more. */
const COLORED = 30_000;
/** Up to this width it takes the whole screen. */
const NARROW = 768;
const LANGUAGE: Record<PreviewKind, string> = { page: "html", drawing: "xml", diagram: "", document: "markdown", reading: "" };
const ICON: Record<PreviewKind, IconSource> = { page: icons.globe, drawing: icons.image, diagram: icons.network, document: icons.fileText, reading: icons.link };

const nameOf = (item: PreviewItem) => item.title ?? t(`preview.${item.kind}`);
/** For a screen reader: the content chooses its title, so what the app calls it comes first. */
const headingOf = (item: PreviewItem) => t("preview.region", { title: nameOf(item) });

/** Opens what a reply made. */
export function PreviewCard(props: { item: PreviewItem; onOpen: (item: PreviewItem) => void }) {
  return (
    <PressTarget accessibilityLabel={t("preview.open", { title: nameOf(props.item) })} onPress={() => props.onOpen(props.item)}
      class={`min-h-(--touch) max-w-full self-start flex-row items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-1.5 shadow-xs ${LIT}`}>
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
  onClose: () => void;
}

/** The chat, with the preview beside it where there is room and in a sheet elsewhere. */
export function WithPreview(props: Omit<PreviewProps, "item"> & { item?: PreviewItem; children: JSX.Element }) {
  const beside = () => windowSize().width >= BESIDE;
  const narrow = () => windowSize().width < NARROW;
  const fills = () => narrow() || isLow();
  const bodyOf = (item: PreviewItem) => <If when={item.kind === "reading"} else={<Body {...props} item={item} />}><Reading item={item} /></If>;
  return (
    <View class="min-h-0 flex-1 flex-row">
      <View class="min-w-0 flex-1">{props.children}</View>
      <If when={props.item}>
        {(item) => (
          <If when={beside()} else={
            <SheetFrame open full={narrow()} title={headingOf(item())} heading={nameOf(item())} mark={<Icon source={ICON[item().kind]} muted />} actions={<Actions item={item()} saveFile={props.saveFile} />} onClose={props.onClose}>
              <View class="min-h-0" classList={{ "flex-1": fills(), shrink: !fills() }} style={{ height: fills() ? undefined : Math.round(windowSize().height * 0.75) }}>
                {bodyOf(item())}
              </View>
            </SheetFrame>
          }>
            <View role="region" accessibilityLabel={headingOf(item())} class="w-[42%] border-l border-border bg-background">
              <Heading item={item()} saveFile={props.saveFile} onClose={props.onClose} />
              {bodyOf(item())}
            </View>
          </If>
        )}
      </If>
    </View>
  );
}

function Heading(props: { item: PreviewItem; saveFile?: SaveFile; onClose: () => void }) {
  let close: ViewRef | undefined;
  // For a keyboard and a screen reader the preview begins here.
  requestAnimationFrame(() => close?.focus());
  return (
    <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-1 border-b border-border pl-4" style={{ paddingRight: titleBar().right + 8 }}>
      <Icon source={ICON[props.item.kind]} muted />
      <Text role="header" accessibilityLevel={2} accessibilityLabel={headingOf(props.item)} class="ml-1 min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{nameOf(props.item)}</Text>
      <Actions item={props.item} saveFile={props.saveFile} />
      <IconButton ref={(button) => { close = button; }} ghost label={t("preview.close")} icon={icons.x} onPress={props.onClose} />
    </View>
  );
}

/** What can be done with it, whichever way it is looked at. */
function Actions(props: { item: PreviewItem; saveFile?: SaveFile }) {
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
    <IconButton ghost size="sm" label={t("preview.copySource")} icon={icons.copy} onPress={() => void copyItem({ text: props.item.source })} />
    <If when={props.saveFile}>{(saveFile) => <IconButton ghost size="sm" label={t("preview.save")} icon={icons.download} onPress={() => void save(saveFile())} />}</If>
  </>;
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
  const go = (step: number) => { const item = versions()[index() + step]; if (item) { started.set(undefined); props.onItem(item); } };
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
          <View role="group" accessibilityLabel={t("preview.version", { index: index() + 1, count: versions().length })} class="flex-row items-center">
            <IconButton ghost size="sm" label={t("preview.earlier")} icon={icons.chevronLeft} disabled={index() === 0} onPress={() => go(-1)} />
            <Text accessibilityLiveRegion="polite" class="text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${index() + 1}/${versions().length}`}</Text>
            <IconButton ghost size="sm" label={t("preview.later")} icon={icons.chevronRight} disabled={index() === versions().length - 1} onPress={() => go(1)} />
          </View>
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
            <Source item={props.item} />
          </If>
        </Scroll>
      </If>
    </View>
  );
}

function Source(props: { item: PreviewItem }) {
  const block = colorCode(() => props.item.source, () => props.item.source.length > COLORED ? undefined : LANGUAGE[props.item.kind]);
  return (
    // As for the code of a reply: a change of a View tells NSH to draw.
    <View testID={block.colored() ? "source-colored" : "source"}>
      <TextView selectable document={block.document()} codeBlockActions={[]} />
    </View>
  );
}

function Notice(props: { text: string; children?: JSX.Element }) {
  return (
    <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
      <Icon source={icons.info} size={14} muted />
      <Text role="status" class="min-w-0 flex-1 text-xs leading-4 text-foreground">{props.text}</Text>
      {props.children}
    </View>
  );
}
