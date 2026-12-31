import type { JSX } from "nsh";
import { Switch as BaseSwitch } from "nsh/base";

// Use the track and thumb geometry from the NSH Switch example.
export function Switch(props: { label: string; checked: boolean; disabled?: boolean; busy?: boolean; /** For a row of the sidebar. */ small?: boolean; /** It is on, but what it switches does not work, or not yet. */ waiting?: boolean; onToggle: (checked: boolean) => void }): JSX.Element {
  return (
    <BaseSwitch
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled || props.busy}
      onChange={({ checked }) => props.onToggle(checked)}
      class={`rounded-full disabled:opacity-50 items-center justify-center pointer-coarse:min-w-(--touch) pointer-coarse:h-(--touch) ${props.small ? "h-6" : "pointer-coarse:-my-2.5"}`}
      trackClass={`${props.small ? "w-8" : "w-11"} rounded-full bg-switch-off p-0.5 transition-colors motion-reduce:transition-none ${props.waiting ? "" : "checked:bg-signal"} focus-visible:ring-3 focus-visible:ring-ring/30`}
      thumbClass={`${props.small ? "size-3.5 checked:translate-x-3.5" : "size-5 checked:translate-x-5"} rounded-full bg-background dark:bg-foreground ${props.waiting ? "" : "dark:checked:bg-brand-foreground"} shadow-sm transition-transform motion-reduce:transition-none`}
    />
  );
}
