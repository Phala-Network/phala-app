import { Text, View, type JSX } from "nsh";

export const SURFACE = "gap-(--gap-card) rounded-(--radius-card) bg-card p-(--gap-card)";

/** The ground of what the user said. */
export const BUBBLE = "max-w-[78%] gap-2 rounded-(--radius-bubble) bg-accent px-[18px] py-2.5";

/** Of a card or another part of a page or a sheet, one step above the titles of its rows. */
export const SECTION_TITLE = "text-base font-semibold text-foreground";

export function Card(props: { title?: string; children?: JSX.Element }) {
  return (
    <View class={SURFACE}>
      <If when={props.title}>
        <Text class={SECTION_TITLE}>{props.title}</Text>
      </If>
      {props.children}
    </View>
  );
}

export function CardHeader(props: { title: string; description?: string; adornment?: JSX.Element; action?: JSX.Element }): JSX.Element {
  return (
    // As high with a small icon as with a button, so that the titles of cards side by side are level.
    <View class="min-h-(--height-button) flex-row items-center gap-3">
      <View class="min-w-0 flex-1 gap-1.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <Text role="header" class={SECTION_TITLE}>{props.title}</Text>
          {props.adornment}
        </View>
        <If when={props.description}>
          <Text class="text-sm text-muted-foreground">{props.description}</Text>
        </If>
      </View>
      {props.action}
    </View>
  );
}

export function Section(props: { title: string; detail?: string; children?: JSX.Element }): JSX.Element {
  return (
    <View class="gap-1">
      <View class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Text role="header" class={SECTION_TITLE}>{props.title}</Text>
        <If when={props.detail}><Text class="text-xs text-muted-foreground">{props.detail}</Text></If>
      </View>
      <View>{props.children}</View>
    </View>
  );
}
