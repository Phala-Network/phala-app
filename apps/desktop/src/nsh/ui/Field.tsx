import { type InputRef, signal, Text, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { Label } from "./Display";

/** What is typed in or chosen from. For a finger it has the room of `--touch`, and text of 16 px: Safari on iPhone zooms in on smaller fields. */
export const CONTROL = "h-(--height-input) pointer-coarse:h-(--touch)";
export const CONTROL_TEXT = "text-sm pointer-coarse:text-[16px]";

/** The surface of a message: a colour of its own, so the line is quiet, and stronger where one writes. A single field keeps the stronger line, as it also stands on cards and dialogs. */
export const WRITING = "border border-control-border bg-field focus-within:border-input/70 shadow-[0_1px_2px_rgba(0,0,0,0.04),0_6px_20px_rgba(0,0,0,0.05)] transition-colors duration-150";

interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  maxLength?: number;
  secret?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  onSubmit?: () => void;
  /** What is wrong with the value. It is told below the field. */
  error?: string;
  /** For what is compared letter by letter. */
  mono?: boolean;
  ref?: (node: InputRef) => void;
}

export function Field(props: FieldProps) {
  const problem = signal<ViewRef | undefined>(undefined);
  return (
    <View class="gap-2">
      <Label text={props.label} />
      <Input
        ref={(node) => props.ref?.(node)}
        class={`w-full rounded-(--radius-field) border ${props.error ? "border-destructive" : "border-input focus:border-ring"} bg-field px-3 ${CONTROL} ${CONTROL_TEXT} ${props.mono ? "font-mono" : ""} text-foreground placeholder:text-muted-foreground focus:ring-2 focus:ring-ring/30`}
        accessibilityState={{ invalid: Boolean(props.error) }}
        accessibilityDescribedBy={props.error ? problem() : undefined}
        accessibilityLabel={props.label}
        placeholder={props.placeholder}
        value={props.value}
        maxLength={props.maxLength}
        masked={props.secret}
        disabled={props.disabled}
        autoFocus={props.autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
      />
      <If when={props.error}>{(error) => <Text ref={problem.set} role="alert" class="text-sm leading-5 text-destructive">{error()}</Text>}</If>
    </View>
  );
}

/** Several lines of text. The label is for screen readers: the page shows its own. */
export function TextArea(props: Pick<FieldProps, "label" | "value" | "onChange" | "placeholder" | "maxLength" | "autoFocus" | "disabled"> & { tall?: boolean; onBlur?: () => void }) {
  return (
    <Input multiline autoFocus={props.autoFocus} disabled={props.disabled} classList={{ "opacity-50": Boolean(props.disabled) }} accessibilityLabel={props.label} placeholder={props.placeholder} value={props.value} maxLength={props.maxLength} onChange={({ value }) => props.onChange(value)} onBlur={() => props.onBlur?.()}
      class={`${props.tall ? "h-64" : "h-28"} rounded-(--radius-field) border border-input bg-field px-3 py-2 ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30`} />
  );
}
