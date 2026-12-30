import { Image, Text, View } from "nsh";
import { Icon, IconButton, icons } from "../ui";
import { formatBytes } from "./attachments";
import type { Attachment } from "./engine/types";
import { t } from "./i18n";

/** A picture or a file, in the composer (with `onRemove`) or above a sent message. */
export function AttachmentChip(props: { attachment: Attachment; onRemove?: () => void }) {
  const size = () => props.onRemove ? { width: 64, height: 64, borderRadius: 12 } : { width: 160, height: 120, borderRadius: 16 };
  const file = () => props.attachment.type === "file" ? props.attachment : undefined;
  return (
    <If when={file()} else={
      <View>
        <Image src={props.attachment.type === "image" ? props.attachment.dataUrl : ""} accessibilityLabel={props.attachment.name} style={{ ...size(), objectFit: "cover" }} />
        <If when={props.onRemove}>{(remove) => (
          <View class="absolute right-1 top-1"><IconButton size="xs" label={t("attach.remove", { name: props.attachment.name })} icon={icons.x} onPress={() => remove()()} /></View>
        )}</If>
      </View>
    }>
      {(item) => (
        <View class="h-16 max-w-60 flex-row items-center gap-2.5 rounded-xl border border-border bg-card pl-3" classList={{ "pr-1.5": Boolean(props.onRemove), "pr-4": !props.onRemove }}>
          <Icon source={icons.fileText} size={20} muted />
          <View class="min-w-0 shrink gap-0.5">
            <Text class="truncate text-sm font-medium text-foreground">{item().name}</Text>
            <Text class="text-xs text-muted-foreground">{formatBytes(item().size)}</Text>
          </View>
          <If when={props.onRemove}>{(remove) => <IconButton ghost size="xs" label={t("attach.remove", { name: item().name })} icon={icons.x} onPress={() => remove()()} />}</If>
        </View>
      )}
    </If>
  );
}
