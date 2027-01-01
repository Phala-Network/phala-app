import { signal, Text, View } from "nsh";
import { Button, SheetContent, SheetFrame } from "../ui";
import { AttachmentChip, extentOf } from "./AttachmentChip";
import { copyItem } from "./clipboard";
import type { Attachment, FilePart, ImagePart } from "./engine/types";
import { t } from "./i18n";
import { PictureSheet } from "./Picture";

/** A picture in a reply, as an old chat may have: small, and whole once it is pressed. */
export function PictureInReply(props: { picture: ImagePart }) {
  const open = signal(false);
  return <>
    <View class="flex-row"><AttachmentChip attachment={props.picture} onOpen={() => open.set(true)} /></View>
    <If when={open()}><AttachmentSheet attachment={props.picture} onClose={() => open.set(false)} /></If>
  </>;
}

/** A picture as a whole, or the text of a file, from what the chat holds. The text is shown as it is: nothing in it is run, loaded or a link. */
export function AttachmentSheet(props: { attachment: Attachment; onClose: () => void }) {
  const { attachment } = props;
  return attachment.type === "image" ? <PictureSheet source={attachment.dataUrl} name={attachment.name} onClose={props.onClose} /> : <FileText file={attachment} onClose={props.onClose} />;
}

function FileText(props: { file: FilePart; onClose: () => void }) {
  const copied = signal(false);
  const copy = async () => { if (await copyItem({ text: props.file.text })) copied.set(true); };
  return (
    <SheetFrame open title={props.file.name} description={`${t("attach.text")} · ${extentOf(props.file)}`} onClose={props.onClose}>
      <SheetContent footer={<Button label={t(copied() ? "common.copied" : "attach.copyText")} onPress={() => void copy()} />}>
        <Text class="select-text text-sm leading-5 text-foreground">{props.file.text}</Text>
      </SheetContent>
    </SheetFrame>
  );
}
