// What a reply made, beside the chat or in a sheet over it: a page, a drawing, a
// diagram or a document, its source, and its earlier versions in the same chat.
import { colorScheme, Scroll, signal, Text, View, windowSize, type JSX, type ViewRef } from "nsh";
import { TextView } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { Button, Icon, IconButton, icons, LIT, PressTarget, Segmented, SheetFrame, type IconSource } from "../../ui";
import { notify } from "../../ui/Notifications";
import { copyItem } from "../clipboard";
import { colorCode } from "../code-colors";
import type { Message } from "../engine/types";
import { t } from "../i18n";
import { Markdown } from "../Markdown";
import type { SaveFile } from "../save-file";
import { fileName, hasScripts, itemsOf, needsOthers, type PreviewItem, type PreviewKind, sameItem, tooLarge, versionsOfItem } from "./find";
import { canRun, Frame } from "./Frame";

/** From this width there is room for the chats, the chat and a preview. */
const BESIDE = 1080;
/** Coloring takes long for more. */
const COLORED = 30_000;
const LANGUAGE: Record<PreviewKind, string> = { page: "html", drawing: "xml", diagram: "", document: "markdown" };
const ICON: Record<PreviewKind, IconSource> = { page: icons.globe, drawing: icons.image, diagram: icons.network, document: icons.fileText };

const nameOf = (item: PreviewItem) => item.title ?? t(`preview.${item.kind}`);
/** The content chooses its title, so what the app calls it comes first. */
const headingOf = (item: PreviewItem) => t("preview.region", { title: nameOf(item) });

/** Below a reply: opens what can be shown of it. */
export function PreviewCards(props: { message: Message; onOpen: (item: PreviewItem) => void }) {
  return (
    <If when={itemsOf(props.message).length}>
      <View class="flex-row flex-wrap gap-2">
        <Each of={itemsOf(props.message)} key={({ place }) => place}>
          {(item) => (
            <PressTarget accessibilityLabel={t("preview.open", { title: nameOf(item()) })} onPress={() => props.onOpen(item())}
              class={`min-h-(--touch) max-w-full flex-row items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-1.5 shadow-xs ${LIT}`}>
              <Icon source={ICON[item().kind]} size={20} muted />
              <View class="min-w-0 shrink">
                <Text class="truncate text-sm font-medium text-foreground">{nameOf(item())}</Text>
                <Text class="text-xs text-muted-foreground">{item().title ? t(`preview.${item().kind}`) : t("preview.shown")}</Text>
              </View>
              <Icon source={icons.chevronRight} size={14} muted />
            </PressTarget>
          )}
        </Each>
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
  return (
    <View class="min-h-0 flex-1 flex-row">
      <View class="min-w-0 flex-1">{props.children}</View>
      <If when={props.item}>
        {(item) => (
          <If when={beside()} else={
            <SheetFrame open title={headingOf(item())} onClose={props.onClose}>
              <View class="min-h-0 shrink" style={{ height: Math.round(windowSize().height * 0.75) }}>
                <Body {...props} item={item()} />
              </View>
            </SheetFrame>
          }>
            <View role="region" accessibilityLabel={headingOf(item())} class="w-[42%] border-l border-border bg-background">
              <Heading item={item()} onClose={props.onClose} />
              <Body {...props} item={item()} />
            </View>
          </If>
        )}
      </If>
    </View>
  );
}

function Heading(props: { item: PreviewItem; onClose: () => void }) {
  let close: ViewRef | undefined;
  // For a keyboard and a screen reader the preview begins here.
  requestAnimationFrame(() => close?.focus());
  return (
    <View desktop={{ windowDrag: true }} class="h-12 flex-row items-center gap-1 border-b border-border pl-4" style={{ paddingRight: titleBar().right + 8 }}>
      <Text role="header" accessibilityLevel={2} class="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{headingOf(props.item)}</Text>
      <IconButton ref={(button) => { close = button; }} ghost label={t("preview.close")} icon={icons.x} onPress={props.onClose} />
    </View>
  );
}

function Body(props: PreviewProps) {
  const view = signal<"shown" | "source">("shown");
  const unavailable = signal(false);
  const runs = signal(false);
  void canRun().then((can) => runs.set(can));
  /** The item whose scripts the user started. Another version starts still again. */
  const started = signal<PreviewItem | undefined>(undefined);
  const running = () => { const item = started(); return Boolean(item && sameItem(item, props.item)); };
  const versions = () => versionsOfItem(props.messages, props.item);
  const index = () => versions().findIndex((item) => sameItem(item, props.item));
  const go = (step: number) => { const item = versions()[index() + step]; if (item) { started.set(undefined); props.onItem(item); } };
  const framed = () => props.item.kind !== "document";
  const onlySource = () => tooLarge(props.item) ? t("preview.large") : framed() && unavailable() ? t("preview.unavailable") : undefined;
  const source = () => view() === "source" || onlySource() !== undefined;
  const scripted = () => props.item.kind === "page" && hasScripts(props.item.source);
  const save = async (saveFile: SaveFile) => {
    try {
      await saveFile(fileName(props.item, t(`preview.${props.item.kind}`)), props.item.source);
      if (framed() && hasScripts(props.item.source)) notify(t("preview.savedScripts"), "neutral");
    } catch {
      notify(t("export.failed"), "danger");
    }
  };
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
        <IconButton ghost size="sm" label={t("preview.copySource")} icon={icons.copy} onPress={() => void copyItem({ text: props.item.source })} />
        <If when={props.saveFile}>{(saveFile) => <IconButton ghost size="sm" label={t("preview.save")} icon={icons.download} onPress={() => void save(saveFile())} />}</If>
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
          {() => <Frame item={props.item} label={nameOf(props.item)} running={running()} onUnavailable={() => unavailable.set(true)} />}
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
