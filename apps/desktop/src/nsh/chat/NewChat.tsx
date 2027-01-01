// A chat before its first message: a greeting, and the message box unless that is at the foot of the page. It is also the home of the app.
import { keyboardFrame, safeArea, Scroll, signal, Text, View, windowSize, type JSX } from "nsh";
import { Button, Rise, StartMark } from "../ui";
import { EXAMPLES } from "./examples";
import { t } from "./i18n";
import type { ChatStore } from "./store";

/** The bar above, and about how high the greeting and an empty box are. */
const BAR = 56;
const HEIGHT = 228;

export function NewChat(props: { store: ChatStore; composer?: () => JSX.Element; /** One of the examples is in the message box now. */ onExample: () => void }) {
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
  const { store } = props;
  const unwritten = () => { const { text, attachments, reading } = store.unsent.draft(); return !text && !attachments.length && !reading.length; };
  /** They go once something is written, and where a model could not do them. */
  const examples = () => (
    <If when={!low() && store.canCompute() && unwritten()}>
      <View role="group" accessibilityLabel={t("example.label")} class="w-full max-w-(--width-column) flex-row flex-wrap justify-center gap-2 self-center px-3 pt-5">
        {EXAMPLES.map((name) => <Button size="sm" label={t(`example.${name}`)} onPress={() => { store.unsent.writeDraft((draft) => ({ ...draft, text: t(`example.${name}.text`) })); props.onExample(); }} />)}
      </View>
    </If>
  );
  const greeting = () => (
    <If when={!low()}><If when={!temporary()} else={
      <View class="items-center gap-2 px-4" classList={{ "pb-5": Boolean(props.composer) }}>
        <Text role="header" class="text-center text-2xl font-medium tracking-[-0.018em] text-foreground">{t("page.temporary")}</Text>
        <Text class="max-w-md text-pretty text-center text-sm leading-5 text-muted-foreground">{t("page.temporaryAbout")}</Text>
      </View>
    }>
      <View class="w-full max-w-(--width-column) items-center gap-5 self-center px-5" classList={{ "pb-8": Boolean(props.composer) }}>
        <StartMark size={36} />
        <Rise step={0} class="min-w-0 shrink"><Text role="header" class="text-center text-[30px] leading-[38px] font-medium tracking-[-0.022em] text-foreground">{t("page.welcome")}</Text></Rise>
      </View>
    </If></If>
  );
  return (
    <If when={props.composer} else={
      <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="min-h-full justify-center py-4">{greeting()}{examples()}</Scroll>
    }>
      {(composer) => (
        <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="pb-6" style={{ paddingTop: 0 }}>
          <View style={{ marginTop: top() }} onLayout={({ bounds }) => height.set(bounds.size.height)}>
            {greeting()}
            {composer()()}
            {examples()}
          </View>
        </Scroll>
      )}
    </If>
  );
}
