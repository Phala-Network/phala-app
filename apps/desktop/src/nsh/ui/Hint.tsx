import { Text } from "nsh";
import { Tooltip } from "nsh/base";

/** What an element's `tooltip` is: NSH shows no plain text there. Never on touch screens. */
export function Hint(props: { label: string; about?: string }) {
  return (
    <Tooltip class="max-w-64 gap-0.5 rounded-(--radius-popup) border border-border bg-popover px-2.5 py-1.5 shadow-lg transition-opacity duration-100 ease-out" startingClass="opacity-0">
      <Text class="text-xs font-medium text-popover-foreground">{props.label}</Text>
      <If when={props.about}><Text class="text-xs leading-4 text-muted-foreground">{props.about}</Text></If>
    </Tooltip>
  );
}
