import { Image, Scroll, signal, View, windowSize } from "nsh";
import { PressTarget, SheetFrame } from "../ui";
import { t } from "./i18n";

/** A picture of a message, cut to one size. `onOpen` shows it as a whole. */
export function Picture(props: { source: string; name: string; small?: boolean; onOpen?: () => void }) {
  const size = () => props.small ? { width: 64, height: 64, borderRadius: 8 } : { width: 160, height: 120, borderRadius: 8 };
  return (
    <View>
      <Image src={props.source} role="image" accessibilityLabel={props.name} style={{ ...size(), objectFit: "cover" }} />
      <If when={props.onOpen}>
        <PressTarget accessibilityLabel={t("preview.open", { title: props.name })} onPress={() => props.onOpen?.()}
          class="absolute inset-0 hover:bg-neutral-950/10 active:bg-neutral-950/20" style={{ borderRadius: size().borderRadius }} />
      </If>
    </View>
  );
}

/** The whole picture, as large as there is room. Two fingers make it larger. */
export function WholePicture(props: { source: string; name: string; height?: number; onError?: () => void }) {
  const room = signal({ width: 0, height: 0 });
  return (
    <View class="min-h-0 shrink grow" style={{ height: props.height }} onLayout={({ bounds }) => room.set({ width: bounds.size.width, height: bounds.size.height })}>
      <Scroll maximumZoomScale={4} class="size-full">
        <Image src={props.source} role="image" accessibilityLabel={props.name} style={{ ...room(), objectFit: "contain" }} onError={props.onError} />
      </Scroll>
    </View>
  );
}

export function PictureSheet(props: { source: string; name: string; onClose: () => void }) {
  return (
    <SheetFrame open wide title={props.name} onClose={props.onClose}>
      <WholePicture source={props.source} name={props.name} height={Math.round(windowSize().height * 0.75)} />
    </SheetFrame>
  );
}
