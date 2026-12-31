import { Image, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, SheetContent, SheetFrame } from "../ui";
import { extentOf } from "./AttachmentChip";
import { copyItem } from "./clipboard";
import type { Attachment, FilePart, ImagePart } from "./engine/types";
import { t } from "./i18n";

/** A picture as a whole, or the text of a file, from what the chat holds. The text is shown as it is: nothing in it is run, loaded or a link. */
export function AttachmentSheet(props: { attachment: Attachment; onClose: () => void }) {
  const { attachment } = props;
  return attachment.type === "image" ? <Picture picture={attachment} onClose={props.onClose} /> : <FileText file={attachment} onClose={props.onClose} />;
}

function Picture(props: { picture: ImagePart; onClose: () => void }) {
  const room = signal({ width: 0, height: 0 });
  return (
    <SheetFrame open wide title={props.picture.name} onClose={props.onClose}>
      <View class="min-h-0 shrink grow" style={{ height: Math.round(windowSize().height * 0.75) }} onLayout={({ bounds }) => room.set({ width: bounds.size.width, height: bounds.size.height })}>
        <Scroll maximumZoomScale={4} class="size-full">
          <Image src={props.picture.dataUrl} role="image" accessibilityLabel={props.picture.name} style={{ ...room(), objectFit: "contain" }} />
        </Scroll>
      </View>
    </SheetFrame>
  );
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
