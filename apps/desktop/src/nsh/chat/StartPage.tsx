import { type JSX, keyboardFrame, Scroll, setAccessibilityFocus, Text, View } from "nsh";
import { Icon, type IconSource } from "../ui";

/** One narrow column in the middle: what comes before the chats. */
export function StartPage(props: { corner?: JSX.Element; children?: JSX.Element }) {
  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]" style={{ paddingBottom: keyboardFrame().height }}>
      <Scroll class="min-h-0 flex-1" keyboardShouldPersistTaps="handled" contentClass="min-h-full">
        <View class="h-(--height-bar) flex-row items-center justify-end px-3.5">{props.corner}</View>
        <View class="w-full max-w-sm grow items-center justify-center gap-6 self-center px-4 pb-16 pt-4">{props.children}</View>
      </Scroll>
    </View>
  );
}

/** A step takes the focus when it comes, so that a screen reader and the Tab key start there. `quiet`: something in it takes it. */
export function Step(props: { icon: IconSource; title: string; text: string; quiet?: boolean; children?: JSX.Element }) {
  const { quiet } = props;
  return (
    <View class="w-full items-center gap-6">
      <View class="size-12 items-center justify-center rounded-full bg-muted"><Icon source={props.icon} size={22} /></View>
      <View class="items-center gap-2">
        <Text ref={(title) => { if (!quiet) requestAnimationFrame(() => setAccessibilityFocus(title)); }} role="header" class="text-center text-2xl font-medium tracking-[-0.018em] outline-none text-foreground">{props.title}</Text>
        <Text class="text-pretty text-center text-sm text-muted-foreground">{props.text}</Text>
      </View>
      <View class="w-full gap-3">{props.children}</View>
    </View>
  );
}
