import { View } from "nsh";
import { Input } from "nsh/base";
import { Label } from "./Display";

/** What is typed in or chosen from. For a finger it has the room of `--touch`, and text of 16 px: Safari on iPhone zooms in on smaller fields. */
export const CONTROL = "h-(--height-input) pointer-coarse:h-(--touch)";
export const CONTROL_TEXT = "text-sm pointer-coarse:text-base";

/** The surface of a message: a colour of its own, so the line is quiet, and stronger where one writes. A single field keeps the stronger line, as it also stands on cards and dialogs. */
export const WRITING = "border border-border bg-field focus-within:border-input";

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
}

export function Field(props: FieldProps) {
  return (
    <View class="gap-2">
      <Label text={props.label} />
      <Input
        class={`w-full rounded-(--radius-control) border border-input bg-field px-3 ${CONTROL} ${CONTROL_TEXT} text-foreground focus:border-ring focus:ring-2 focus:ring-ring/30`}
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
    </View>
  );
}

/** Several lines of text. The label is for screen readers: the page shows its own. */
export function TextArea(props: Pick<FieldProps, "label" | "value" | "onChange" | "placeholder" | "maxLength"> & { tall?: boolean; onBlur?: () => void }) {
  return (
    <Input multiline accessibilityLabel={props.label} placeholder={props.placeholder} value={props.value} maxLength={props.maxLength} onChange={({ value }) => props.onChange(value)} onBlur={() => props.onBlur?.()}
      class={`${props.tall ? "h-64" : "h-28"} rounded-(--radius-group) border border-input bg-field px-3 py-2 ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30`} />
  );
}
