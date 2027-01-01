import type { JSX } from "nsh";
import { Switch as BaseSwitch } from "nsh/base";

// Use the track and thumb geometry from the NSH Switch example.
export function Switch(props: { label: string; checked: boolean; disabled?: boolean; /** It changes, and takes no press until then. It keeps the keyboard's focus, which one that is disabled loses. */ busy?: boolean; /** For a row of the sidebar. */ small?: boolean; /** It is on, but what it switches does not work, or not yet. */ waiting?: boolean; onToggle: (checked: boolean) => void }): JSX.Element {
  return (
    <BaseSwitch
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled && !props.busy}
      accessibilityState={{ checked: props.checked, busy: props.busy }}
      onChange={({ checked }) => { if (!props.busy) props.onToggle(checked); }}
      classList={{ "opacity-50": Boolean(props.busy) }}
      class={`group rounded-full disabled:opacity-50 items-center justify-center pointer-coarse:min-w-(--touch) pointer-coarse:h-(--touch) ${props.small ? "h-6" : "pointer-coarse:-my-(--touch-over)"}`}
      trackClass={`${props.small ? "w-8" : "w-11"} rounded-full bg-switch-off p-0.5 transition-colors duration-200 motion-reduce:transition-none ${props.waiting ? "" : "checked:bg-signal"} group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-background`}
      thumbClass={`${props.small ? "size-3.5 checked:translate-x-3.5" : "size-5 checked:translate-x-5"} rounded-full bg-thumb ${props.waiting ? "" : "dark:checked:bg-brand-foreground"} shadow-sm transition-transform duration-200 ease-out motion-reduce:transition-none`}
    />
  );
}
