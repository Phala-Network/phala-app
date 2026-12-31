import { type JSX, Scroll, View } from "nsh";
import { Around } from "./surround";

/** One narrow column in the middle: what comes before the chats. An app around the chat keeps its cards below it. */
export function StartPage(props: { corner?: JSX.Element; children?: JSX.Element }) {
  const around = Around();
  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)]">
      <View class="h-12 flex-row items-center justify-end px-2">{props.corner}</View>
      <Scroll class="min-h-0 flex-1" contentClass={around ? "pb-6" : "min-h-full justify-center"}>
        <View class="w-full max-w-sm items-center gap-6 self-center px-4 pt-4" classList={{ "pb-16": !around, "pb-8": !!around }}>{props.children}</View>
        {around?.cards()}
      </Scroll>
    </View>
  );
}
