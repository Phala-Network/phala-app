import { Image, Text, View, windowSize } from "nsh";
import { Hint, Icon, IconButton, icons, LIT_QUIET, pressRow, PressTarget } from "../ui";
import { formatBytes } from "./attachments";
import type { Attachment, FilePart } from "./engine/types";
import { t } from "./i18n";
import type { Reading } from "./unsent";

const incomplete = ({ extent }: FilePart) => Boolean(extent && extent.read < extent.of);

/** What the model gets of a file: said before it is sent, and above the sent message. */
export function extentOf(file: FilePart): string {
  const { extent, size } = file;
  if (!extent) return formatBytes(size);
  const { unit, read, of } = extent;
  return incomplete(file) ? t(`extent.${unit}.first`, { read, of }) : unit === "percent" ? formatBytes(size) : t(`extent.${unit}`, { count: of });
}

/** Files are wide in the composer of a narrow window, so that the next one is always cut: the row scrolls. */
const narrow = () => windowSize().width < 480;

/** A file on its way into the composer. */
export function ReadingChip(props: { reading: Reading }) {
  return (
    <View class="min-h-16 max-w-60 flex-row items-center gap-2.5 rounded-(--radius-chip) border border-border bg-card pl-3 pr-1.5" classList={{ "min-w-56": narrow() }}>
      <View class="animate-spin motion-reduce:animate-none"><Icon source={icons.loaderCircle} size={20} muted /></View>
      <View class="min-w-0 shrink grow gap-0.5 py-1.5">
        <Text class="truncate text-sm font-medium text-foreground">{props.reading.name}</Text>
        <Text class="text-xs text-muted-foreground">{props.reading.pages ? t("attach.readingPage", props.reading.pages) : t("attach.reading")}</Text>
      </View>
      <IconButton ghost size="xs" label={t("attach.remove", { name: props.reading.name })} icon={icons.x} onPress={props.reading.cancel} />
    </View>
  );
}

/** A picture or a file, in the composer (with `onRemove`) or above a sent message. `onInsert` gets the text of a file that is only text. `onOpen` shows it as a whole. */
export function AttachmentChip(props: { attachment: Attachment; onOpen?: () => void; onRemove?: () => void; onInsert?: (text: string) => void }) {
  const size = () => props.onRemove ? { width: 64, height: 64, borderRadius: 12 } : { width: 160, height: 120, borderRadius: 16 };
  const file = () => props.attachment.type === "file" ? props.attachment : undefined;
  const label = () => t("preview.open", { title: props.attachment.name });
  const row = pressRow({ label, disabled: () => !props.onOpen, onPress: () => props.onOpen?.() });
  return (
    <If when={file()} else={
      <View>
        <Image src={props.attachment.type === "image" ? props.attachment.dataUrl : ""} role="image" accessibilityLabel={props.attachment.name} style={{ ...size(), objectFit: "cover" }} />
        <If when={props.onOpen}>
          <PressTarget accessibilityLabel={label()} onPress={() => props.onOpen?.()} class="absolute inset-0 hover:bg-neutral-950/10 active:bg-neutral-950/20" style={{ borderRadius: size().borderRadius }} />
        </If>
        <If when={props.onRemove}>{(remove) => (
          // Small to the eye, so that the picture is seen, and with room for a finger.
          <PressTarget accessibilityLabel={t("attach.remove", { name: props.attachment.name })} tooltip={<Hint label={t("attach.remove", { name: props.attachment.name })} />} onPress={() => remove()()}
            class="group absolute right-1 top-1 pointer-coarse:right-0 pointer-coarse:top-0 pointer-coarse:size-(--touch) items-end rounded-full pointer-coarse:p-1">
            <View class="size-6 items-center justify-center rounded-full border border-border bg-card group-hover:bg-accent group-active:bg-accent-active"><Icon source={icons.x} size={12} /></View>
          </PressTarget>
        )}</If>
      </View>
    }>
      {(item) => (
        <View {...(props.onOpen ? row.area : {})} class="min-h-16 max-w-60 flex-row items-center gap-2.5 rounded-(--radius-chip) border border-border bg-card pl-3"
          classList={{ ...(props.onOpen ? row.look() : {}), "pr-1.5": Boolean(props.onRemove), "pr-4": !props.onRemove, "min-w-56": Boolean(props.onRemove) && narrow() }}>
          <If when={props.onOpen}><row.Target /></If>
          <Icon source={icons.fileText} size={20} muted />
          <View class="min-w-0 shrink grow gap-0.5 py-1.5">
            <Text class="truncate text-sm font-medium text-foreground">{item().name}</Text>
            <If when={props.onInsert && item().mediaType === "text/plain" && !item().extent} else={
              <Text class="text-xs" classList={{ "text-muted-foreground": !incomplete(item()), "text-warning": incomplete(item()) }}>{extentOf(item())}</Text>
            }>
              <PressTarget onPress={() => props.onInsert?.(item().text)} class={`-my-1 -ml-1.5 h-6 pointer-coarse:-my-[calc(var(--touch-over)+4px)] pointer-coarse:h-(--touch) justify-center self-start rounded-(--radius-tag) px-1.5 ${LIT_QUIET}`}>
                <Text class="text-xs font-medium text-foreground underline">{t("paste.insert")}</Text>
              </PressTarget>
            </If>
          </View>
          <If when={props.onRemove}>{(remove) => <IconButton ghost size="xs" label={t("attach.remove", { name: item().name })} icon={icons.x} onPress={() => remove()()} />}</If>
        </View>
      )}
    </If>
  );
}
