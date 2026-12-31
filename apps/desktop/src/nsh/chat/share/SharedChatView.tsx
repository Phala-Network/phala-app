// A shared copy as its readers see it: on the page the link leads to, and in the
// preview before the link is made. It only shows; a page of a reply stays source code.
import { List, signal, Text, View, type JSX } from "nsh";
import { Icon, icons, LIT_QUIET, PressTarget } from "../../ui";
import { passagesOf } from "../engine/quote";
import { t } from "../i18n";
import { Markdown } from "../Markdown";
import { Picture } from "../Picture";
import { SourceList } from "../SourceList";
import type { SharedAttachment, SharedMessage } from "./copy";

export function SharedChatView(props: {
  messages: readonly SharedMessage[];
  /** Before the messages. */
  header?: JSX.Element;
  /** After them. */
  footer?: JSX.Element;
  /** Shows a picture as a whole. */
  onPicture?: (source: string) => void;
  /** Lies in a page that scrolls it. */
  inPage?: boolean;
}) {
  // List cells are reused, so what a row shows is kept here.
  const opened = signal<ReadonlySet<string>>(new Set());
  const toggle = (file: string) => opened.update((all) => {
    const next = new Set(all);
    if (!next.delete(file)) next.add(file);
    return next;
  });
  return (
    <List each={props.messages} keyExtractor={(_, index) => String(index)} estimatedItemSize={160} viewport={props.inPage ? "parent" : "own"} header={props.header} footer={props.footer}
      accessibilityLabel={t("message.list")} testID="shared" class={props.inPage ? "" : "flex-1"} contentClass="py-3">
      {(message, index) => {
        const mine = () => message().role === "user";
        return (
          <View class="w-full max-w-3xl gap-2 self-center px-4 py-2" classList={{ "items-end": mine() }}>
            <If when={!mine()}>
              <Text role="header" accessibilityLevel={2} accessibilityLabel={t("message.from", { model: message().model ?? "" })} class="truncate text-sm font-medium text-muted-foreground">{message().model}</Text>
            </If>
            <If when={message().attachments.length}>
              <View class="max-w-full flex-row flex-wrap items-end gap-2" classList={{ "justify-end": mine() }}>
                <Each of={message().attachments}>
                  {(part, place) => <Attached part={part()} open={opened().has(`${index()} ${place()}`)} onToggle={() => toggle(`${index()} ${place()}`)} onPicture={props.onPicture} />}
                </Each>
              </View>
            </If>
            <If when={message().text}>
              <If when={mine()} else={<Markdown text={message().text} sources={message().sources} streaming={false} />}>
                <Sent text={message().text} />
              </If>
            </If>
            <If when={message().sources.length}>
              <SourceList sources={message().sources} />
            </If>
          </View>
        );
      }}
    </List>
  );
}

function Sent(props: { text: string }) {
  return (
    <View class="max-w-[85%] gap-2 rounded-(--radius-bubble) bg-accent px-4 py-2.5">
      <Each of={passagesOf(props.text)}>
        {(passage) => (
          <View classList={{ "border-l-2 border-input pl-3": passage().quote }}>
            <Text accessibilityLabel={passage().quote ? t("message.quoted", { text: passage().text }) : undefined}
              class="select-text" classList={{ "text-sm leading-5 text-muted-foreground": passage().quote, "text-(length:--text-reading) leading-[var(--leading-reading)] text-foreground": !passage().quote }}>{passage().text}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function Attached(props: { part: SharedAttachment; open: boolean; onToggle: () => void; onPicture?: (source: string) => void }) {
  const picture = () => props.part.type === "image" ? props.part : undefined;
  const file = () => props.part.type === "file" ? props.part : undefined;
  const omitted = () => props.part.type === "omitted" ? props.part : undefined;
  return <>
    <If when={picture()}>
      {(part) => <Picture source={part().dataUrl} name={t("message.image")} onOpen={props.onPicture && (() => props.onPicture!(part().dataUrl))} />}
    </If>
    <If when={file()}>
      {(part) => (
        <View class="max-w-full gap-2 rounded-(--radius-chip) border border-border bg-card px-3 py-1">
          <PressTarget accessibilityLabel={part().name} accessibilityState={{ expanded: props.open }} onPress={props.onToggle} class={`-mx-2 min-h-9 pointer-coarse:min-h-(--touch) flex-row items-center gap-2.5 rounded-(--radius-control) px-2 ${LIT_QUIET}`}>
            <Icon source={icons.fileText} size={20} muted />
            <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground">{part().name}</Text>
            <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={14} muted />
          </PressTarget>
          <If when={props.open}><Text class="select-text pb-2 text-sm leading-5 text-foreground">{part().text}</Text></If>
        </View>
      )}
    </If>
    <If when={omitted()}>
      {(part) => (
        <View class="flex-row items-center gap-2 rounded-(--radius-chip) border border-dashed border-border px-3 py-2">
          <Icon source={part().kind === "file" ? icons.fileText : icons.image} muted />
          <Text class="min-w-0 shrink text-sm text-muted-foreground">{t(`share.leftOut.${part().kind}`)}</Text>
        </View>
      )}
    </If>
  </>;
}
