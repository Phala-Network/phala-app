import { Text, type JSX } from "nsh";

/** Muted text with one part marked `**so**` in the foreground color. The mark is in the text, as its place depends on the language. */
export function LeadText(props: { text: string; class?: string }): JSX.Element {
  const part = (index: number) => props.text.split("**")[index] ?? "";
  return (
    <Text class={`min-w-0 flex-1 text-muted-foreground ${props.class ?? ""}`}>
      {part(0)}<Text class="font-medium text-foreground">{part(1)}</Text>{part(2)}
    </Text>
  );
}
