import { Text, View, type JSX } from "nsh";
import { PressTarget } from "./Button";
import { Icon } from "./Icon";
import { icons } from "./icons";

const COLUMNS = {
  2: "grid-cols-2 @max-[560px]/start:grid-cols-1",
  3: "grid-cols-3 @max-[640px]/start:grid-cols-1",
  // The names of tools and an address need more room than a switch.
  4: "grid-cols-[0.92fr_1.2fr_1.035fr_1.08fr] @max-[640px]/start:grid-cols-2 @max-[380px]/start:grid-cols-1",
} as const;

/** One calm row under the message box, as wide as the box. It wraps where there is no room. */
export function StartCards(props: { count: keyof typeof COLUMNS; children?: JSX.Element }) {
  return (
    <View class="@container/start w-full max-w-3xl self-center px-3">
      <View class={`grid gap-3 ${COLUMNS[props.count]}`}>{props.children}</View>
    </View>
  );
}

/** The one thing a card says, on the same line in each of them. What acts on it stands at its end. */
export function StartFact(props: { text: string; class?: string; /** It changes by itself, and is worth saying aloud. */ live?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-h-8 flex-row items-center justify-between gap-1">
      <Text accessibilityLiveRegion={props.live ? "polite" : undefined} class={`min-w-0 shrink text-lg leading-6 font-semibold ${props.class ?? "text-foreground"}`}>{props.text}</Text>
      {props.children}
    </View>
  );
}

/** What belongs to the fact. */
export const StartNote = (props: { text: string }) => <Text class="min-h-4 text-pretty text-xs leading-4 text-muted-foreground">{props.text}</Text>;

/** One fact and one action. Its title leads to its page. `wide` is for what needs the user first: it has a row of its own. */
export function StartCard(props: { title: string; openLabel?: string; onOpen?: () => void; wide?: boolean; children?: JSX.Element }) {
  return (
    <View role="group" accessibilityLabel={props.title} class="gap-1.5 rounded-(--radius-group) border border-card-border bg-card p-3" classList={{ "col-span-full": !!props.wide, "min-h-36": !props.wide }}>
      <If when={props.onOpen} else={<Text class="min-h-6 text-xs leading-6 font-medium text-muted-foreground">{props.title}</Text>}>
        <PressTarget accessibilityLabel={props.openLabel ?? props.title} onPress={() => props.onOpen?.()} hitSlop={10} class="min-h-6 flex-row items-center gap-1 self-start rounded-(--radius-item) hover:opacity-70">
          <Text class="text-xs font-medium text-muted-foreground">{props.title}</Text>
          <Icon source={icons.chevronRight} size={12} muted />
        </PressTarget>
      </If>
      {props.children}
    </View>
  );
}
