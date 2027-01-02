import { effect, fontScale, keymap, signal } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { enterSends } from "./preferences";
import { sizeOf } from "../ui";
import { SEND_KEYS } from "./shortcuts";

const LINE = sizeOf("leading-writing");
/** What is written in the field. */
export const WRITTEN = "text-(length:--text-writing) leading-[var(--leading-writing)] text-foreground";
/** Beside the text in the field, on each side. */
export const BESIDE = 10;

/** The field a message, or another text that Enter ends, is written in. It grows with it, up to `maxLines`. */
export function MessageInput(props: Pick<InputProps, "ref" | "autoFocus" | "maxLength" | "onPaste" | "onCompositionChange" | "testID"> & {
  /** Says what it is for. */
  label: string;
  /** Stands in it while it is empty, in place of `label`. */
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onEscape?: () => void;
  /** Other keys that do something while it has the focus. */
  keys?: Readonly<Record<string, () => void>>;
  maxLines?: number;
}) {
  const height = signal(LINE);
  const focused = signal(false);
  // Only from the field: with a dialog or a menu open, Escape closes that.
  effect(() => {
    if (!focused()) return;
    if (props.onEscape) keymap.bind("escape", () => props.onEscape?.(), { when: "always" });
    if (props.keys) keymap.bind(props.keys, { when: "always" });
    if (!enterSends()) keymap.bind(SEND_KEYS, () => props.onSubmit(), { when: "always" });
  });
  return (
    <Input
      ref={props.ref}
      multiline
      autoFocus={props.autoFocus}
      accessibilityLabel={props.label}
      placeholder={props.placeholder ?? props.label}
      value={props.value}
      maxLength={props.maxLength}
      onChange={({ value }) => props.onChange(value)}
      submitBehavior={enterSends() ? "submit" : "newline"}
      onSubmit={() => props.onSubmit()}
      onFocus={() => focused.set(true)}
      onBlur={() => focused.set(false)}
      // Reported, not inserted: a file copied in a file manager also has its name on the clipboard.
      pasteBehavior={props.onPaste ? "report" : "insert"}
      onPaste={props.onPaste}
      onCompositionChange={props.onCompositionChange}
      onContentSizeChange={({ size }) => height.set(size.height)}
      testID={props.testID}
      class={`py-1.5 ${WRITTEN} placeholder:text-muted-foreground`}
      style={{ height: Math.max(LINE, Math.min(LINE * fontScale() * (props.maxLines ?? 7), height())) + 12, paddingHorizontal: BESIDE }}
    />
  );
}
