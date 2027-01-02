// A chat before its first message: a greeting, and the message box unless that is at the foot of the page. It is also the home of the app.
import { keyboardFrame, safeArea, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { Rise, sizeOf, StartMark } from "../ui";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** The bar above, and about how high the greeting and an empty box with the line below it are. */
const BAR = sizeOf("height-bar");
const HEIGHT = 174;

export function NewChat(props: { store: ChatStore; composer?: () => JSX.Element }) {
  const temporary = () => Boolean(props.store.selected().temporary);
  // Of the whole screen: `safeAreaInsets()` is 0 at the top below the bar of a page.
  const free = () => windowSize().height - safeArea().top - BAR - HEIGHT;
  /** A phone on its side with the keyboard up: there is room for the message box alone. */
  const low = () => keyboardFrame().height > 0 && free() < keyboardFrame().height;
  /** How high they are now: the box grows with what is written. */
  const height = signal(HEIGHT);
  /** What the keyboard, or the foot of the screen, leaves above them. */
  const spare = () => free() + HEIGHT - height() - Math.max(keyboardFrame().height, safeArea().bottom);
  // A little above the middle, as the eye wants it. Where there is too little room for that, it makes way.
  const top = () => {
    if (low()) return 8;
    return Math.round(Math.max(8, Math.min(!temporary() ? free() * 0.42 : windowSize().height * 0.22, spare())));
  };
  const greeting = () => (
    <If when={!low()}><If when={!temporary()} else={
      <View class="items-center gap-2 px-4" classList={{ "pb-5": Boolean(props.composer) }}>
        <Text role="header" class="text-center text-2xl font-medium tracking-[-0.018em] text-foreground">{t("page.temporary")}</Text>
        <Text class="max-w-md text-pretty text-center text-sm text-muted-foreground">{t("page.temporaryAbout")}</Text>
      </View>
    }>
      <View class="w-full max-w-(--width-column) flex-row items-center justify-center gap-3 self-center px-5" classList={{ "pb-8": Boolean(props.composer) }}>
        <StartMark size={28} />
        <Rise step={0} class="min-w-0 shrink"><Text role="header" class="text-[26px] leading-[34px] font-medium tracking-[-0.022em] text-foreground">{t("page.welcome")}</Text></Rise>
      </View>
    </If></If>
  );
  return (
    <If when={props.composer} else={
      <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="min-h-full justify-center py-4">{greeting()}</Scroll>
    }>
      {(composer) => (
        <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-6" style={{ paddingTop: 0 }}>
          <View style={{ marginTop: top() }} onLayout={({ bounds }) => height.set(bounds.size.height)}>
            {greeting()}
            {composer()()}
          </View>
        </Scroll>
      )}
    </If>
  );
}
