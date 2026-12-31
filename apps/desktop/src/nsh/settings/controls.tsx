import { signal, Text, View } from "nsh";
import type { ImageAsset, JSX } from "nsh";
import { BrandMark, SECTION_TITLE, Icon, icons, type IconSource, LIT, Switch, PressTarget, toneColor } from "../ui";
import { errorText, t } from "../i18n";

export { ask as confirm } from "../confirm";

/** What a failure says to the user, after what could not be done. */
export function failure(summary: string, error: unknown): string {
  return t("common.failure", { summary, reason: errorText(error) });
}

/**
 * Runs one operation at a time for a control: `busy()` while it runs and
 * `error()` with its failure, written for the user.
 */
export function operation() {
  const busy = signal(false);
  const error = signal<string | undefined>(undefined);
  return {
    busy,
    error,
    clear: () => error.set(undefined),
    async run<T>(task: () => Promise<T>): Promise<T | undefined> {
      if (busy()) return undefined;
      busy.set(true);
      error.set(undefined);
      try {
        return await task();
      } catch (failure) {
        error.set(errorText(failure));
        return undefined;
      } finally {
        busy.set(false);
      }
    },
  };
}

export function SectionTitle(props: { title: string; detail?: string }): JSX.Element {
  return <View class="mb-2 mt-7 min-h-6 flex-row items-center gap-2 first:mt-0">
    <Text class={SECTION_TITLE} role="header">{props.title}</Text>
    <If when={Boolean(props.detail)}><Text class="ml-auto text-xs text-muted-foreground">{props.detail ?? ""}</Text></If>
  </View>;
}

/** `bare`: at the top of a page, with no title that a line parts it from. */
export function List(props: { bare?: boolean; children?: JSX.Element }): JSX.Element {
  return <View class="w-full border-card-border" classList={{ "border-t": !props.bare }}>{props.children}</View>;
}

/** A row of a `List`: title and description, controls at the end (`SettingsItem`). */
export function Row(props: { title: string; leading?: JSX.Element; description?: string; /** The title presses the control, as the label of a switch does. */ onPress?: () => void; children?: JSX.Element }): JSX.Element {
  return <View class="min-h-(--height-row) flex-row flex-wrap items-center gap-x-3 gap-y-2 border-b border-border py-2.5 last:border-b-0">
    {props.leading}
    <View class="min-w-48 flex-1 gap-1" onPress={props.onPress} focusable={false} accessible={props.onPress ? false : undefined}>
      <Text class="text-sm font-medium text-card-foreground">{props.title}</Text>
      <If when={Boolean(props.description)}><Text class={`text-sm text-muted-foreground ${props.onPress ? "" : "select-text"}`}>{props.description ?? ""}</Text></If>
    </View>
    <View class="ml-auto max-w-full flex-row flex-wrap items-center justify-end gap-2">{props.children}</View>
  </View>;
}

/** A row for a value to copy, with the whole width for what it is about: the value in a box as high as the buttons beside it. */
export function ValueRow(props: { title: string; description?: string; value?: string; children?: JSX.Element }): JSX.Element {
  return <View class="gap-2 border-b border-border py-3 last:border-b-0">
    <View class="gap-1">
      <Text class="text-sm font-medium text-card-foreground">{props.title}</Text>
      <If when={props.description}><Text class="select-text text-sm text-muted-foreground">{props.description ?? ""}</Text></If>
    </View>
    <View class="flex-row flex-wrap items-center gap-2">
      <If when={props.value}>{(value) => <View class="min-h-(--height-button) pointer-coarse:min-h-(--touch) min-w-0 flex-1 basis-52 justify-center rounded-(--radius-control) bg-muted px-3 py-1">
        <Text class="select-text font-mono text-sm text-foreground">{value()}</Text>
      </View>}</If>
      <View class="ml-auto flex-row gap-2">{props.children}</View>
    </View>
  </View>;
}

/** A row that opens a dialog or a link (`SettingsLink`). */
export function Link(props: { title: string; description?: string; mark?: ImageAsset; external?: boolean; disabled?: boolean; onPress: () => void }): JSX.Element {
  // The rule is as wide as the page; what answers a press reaches a little over it at both sides.
  return <View class="border-b border-border last:border-b-0"><PressTarget
    role={props.external ? "link" : undefined}
    accessibilityLabel={props.title}
    disabled={props.disabled}
    onPress={() => props.onPress()}
    class={`-mx-3 min-h-(--height-row) flex-row items-center gap-3.5 rounded-(--radius-item) px-3 py-2.5 disabled:opacity-50 ${LIT}`}
  >
    <If when={props.mark}>{(mark) => <BrandMark source={mark()} />}</If>
    <View class="min-w-0 flex-1 gap-1">
      <Text class="text-sm font-medium text-card-foreground">{props.title}</Text>
      <If when={Boolean(props.description)}><Text class="text-sm text-muted-foreground">{props.description ?? ""}</Text></If>
    </View>
    <Icon source={props.external ? icons.externalLink : icons.chevronRight} muted />
  </PressTarget></View>;
}

/** Mount the switch at its saved position once the first read completes. */
export function Toggle(props: { title: string; description?: string; checked: boolean | undefined; disabled?: boolean; busy?: boolean; onToggle: () => void }): JSX.Element {
  return <Row title={props.title} description={props.description} onPress={() => { if (props.checked !== undefined && !props.disabled && !props.busy) props.onToggle(); }}>
    <If when={props.checked !== undefined} else={<View class="h-6 w-11 rounded-full bg-muted" />}>
      <Switch label={props.title} checked={props.checked === true} disabled={props.disabled} busy={props.busy} onToggle={() => props.onToggle()} />
    </If>
  </Row>;
}

/** A status line: an error, a warning or a note. */
export function Notice(props: { icon?: IconSource; text: string | undefined; tone?: "danger" | "warning" | "success" | "neutral" }): JSX.Element {
  const tones = {
    danger: "border-destructive/40 bg-destructive/10 text-destructive",
    warning: "border-warning/40 bg-warning/10 text-warning",
    success: "border-success/40 bg-success/10 text-success",
    neutral: "border-border bg-muted text-muted-foreground",
  } as const;
  return <If when={Boolean(props.text)}>
    <View class={`my-2 flex-row items-start gap-2 rounded-lg border px-3 py-2 ${tones[props.tone ?? "danger"]}`} role={props.tone === "danger" || !props.tone ? "alert" : "status"}>
      <If when={props.icon}>{(source) => <View class="h-5 justify-center">
        <Icon source={source()} color={toneColor(props.tone ?? "danger")} />
      </View>}</If>
      <Text class="min-w-0 flex-1 select-text text-sm">{props.text ?? ""}</Text>
    </View>
  </If>;
}

/** A value shown in monospace, selectable, wrapping anywhere. */
export function Code(props: { text: string }): JSX.Element {
  return <Text class="max-w-full select-text rounded-md bg-muted px-2 py-1 font-mono text-xs text-foreground">{props.text}</Text>;
}
