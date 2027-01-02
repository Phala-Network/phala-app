// What a model changes in a text file: what goes and what comes, told apart by sign and word. Models wrote it, so it is shown as it is and as text alone.
import { Text, View, type ViewRef } from "nsh";
import { BOX, WRITTEN } from "./FolderQuestion";
import type { Change } from "./engine/folder-edit";
import { hiddenIn, marked } from "./engine/hidden";
import { countText, t } from "./i18n";

/** Of what stays the same at the sides of a change, so many characters show when it is long. */
const SIDE = 200;
/** Stands, after the text is marked, for what was left out and does not change. */
const CUT = "⟨…⟩";
const isLow = (text: string, at: number) => /[\udc00-\udfff]/.test(text[at] ?? "");

/** A text in which only the middle differs from `other`. */
function parts(text: string, other: string) {
  const most = Math.min(text.length, other.length);
  let start = 0;
  while (start < most && text[start] === other[start]) start++;
  if (isLow(text, start) || isLow(other, start)) start--;
  let end = 0;
  while (end < most - start && text[text.length - 1 - end] === other[other.length - 1 - end]) end++;
  if (isLow(text, text.length - end) || isLow(other, other.length - end)) end--;
  return [text.slice(0, start), text.slice(start, text.length - end), text.slice(text.length - end)] as const;
}

export const keepEnd = (text: string) => { const at = text.length - SIDE; return at > SIDE ? CUT + marked(text.slice(isLow(text, at) ? at + 1 : at)) : marked(text); };
export const keepStart = (text: string) => text.length > 2 * SIDE ? marked(text.slice(0, isLow(text, SIDE) ? SIDE + 1 : SIDE)) + CUT : marked(text);

/** Characters in it that show nothing. Tabs are marked too, but are nothing to wonder about. */
export const hiddenCount = ({ removed, added }: Change) => [...removed, ...added].reduce((sum, line) => sum + hiddenIn(line).filter((at) => line[at] !== "\t").length, 0);

export const changeSize = ({ removed, added }: Change) => [removed.length && countText("edit.removed", removed.length), added.length && countText("edit.added", added.length)].filter(Boolean).join(" · ");

export function FolderChange(props: { of: Change; /** What goes and comes, without the lines around it. */ part?: (view: ViewRef) => void }) {
  const removed = () => props.of.removed.join("\n");
  const added = () => props.of.added.join("\n");
  const Around = (own: { lines: readonly string[] }) => (
    <If when={own.lines.some(Boolean)}><Text class={`${WRITTEN} px-3 opacity-80`}>{own.lines.map(keepStart).join("\n")}</Text></If>
  );
  /** A change within a line is easily missed, so there it is marked too. */
  const isWithin = () => [removed(), added()].every((text) => text && !text.includes("\n"));
  const Side = (own: { lines: number; text: string; other: string; isNew?: boolean }) => {
    const shown = () => parts(own.text, own.other);
    return (
      <If when={own.lines}>
        <View role="group" accessibilityLabel={t(own.isNew ? "edit.in" : "edit.out")} class="gap-0.5 border-l-4 px-3 py-1.5" classList={{ "border-destructive bg-destructive/8": !own.isNew, "border-success bg-success/8": Boolean(own.isNew) }}>
          <Text class="text-xs font-medium text-foreground">{`${own.isNew ? "+" : "−"} ${t(own.isNew ? "edit.in" : "edit.out")}`}</Text>
          <Text testID={own.isNew ? "added" : "removed"} class={WRITTEN}>{keepEnd(shown()[0])}<Text classList={{ "font-semibold underline": isWithin() }}>{marked(shown()[1])}</Text>{keepStart(shown()[2])}</Text>
        </View>
      </If>
    );
  };
  return (
    <View class={`${BOX} gap-1.5 py-2`}>
      <Around lines={props.of.above} />
      <View ref={props.part} class="gap-1.5">
        <Side lines={props.of.removed.length} text={removed()} other={added()} />
        <Side isNew lines={props.of.added.length} text={added()} other={removed()} />
      </View>
      <Around lines={props.of.below} />
    </View>
  );
}
