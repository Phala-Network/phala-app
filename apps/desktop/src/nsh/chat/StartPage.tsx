import { type JSX, Scroll, View } from "nsh";

/** One narrow column in the middle: what comes before the chats. */
export function StartPage(props: { corner?: JSX.Element; children?: JSX.Element }) {
  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <View class="h-12 flex-row items-center justify-end px-2">{props.corner}</View>
      <Scroll class="min-h-0 flex-1" contentClass="min-h-full justify-center">
        <View class="w-full max-w-sm items-center gap-6 self-center px-4 pb-16 pt-4">{props.children}</View>
      </Scroll>
    </View>
  );
}
