// What the previews of a reply's work and of files have in common.
import { Text, View, type JSX } from "nsh";
import { TextView } from "nsh/base";
import { Icon, icons } from "../../ui";
import { colorCode } from "../code-colors";

/** Coloring takes long for more. */
const COLORED = 30_000;

/** A text as it was written, in color if its language is known. */
export function Source(props: { text: string; language?: string }) {
  const block = colorCode(() => props.text, () => props.text.length > COLORED ? undefined : props.language);
  return (
    // As for the code of a reply: a change of a View tells NSH to draw.
    <View testID={block.colored() ? "source-colored" : "source"}>
      <TextView selectable document={block.document()} codeBlockActions={[]} />
    </View>
  );
}

export function Notice(props: { text: string; children?: JSX.Element }) {
  return (
    <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
      <Icon source={icons.info} size={14} muted />
      <Text role="status" class="min-w-0 flex-1 text-xs leading-4 text-foreground">{props.text}</Text>
      {props.children}
    </View>
  );
}

export function Loading(props: { text: string }) {
  return <View class="flex-1 items-center justify-center"><Text role="status" class="text-sm text-muted-foreground">{props.text}</Text></View>;
}
