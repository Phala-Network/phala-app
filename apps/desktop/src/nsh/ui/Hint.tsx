import { Text } from "nsh";
import { Tooltip } from "nsh/base";
import { FLOATING } from "./motion";

/** What an element's `tooltip` is: NSH shows no plain text there. Never on touch screens. */
export function Hint(props: { label: string; about?: string; /** Beside the element, by this much, where one above it would cover its neighbour in a list. */ beside?: number }) {
  return (
    <Tooltip placement={props.beside === undefined ? "top" : "right"} offset={props.beside ?? 4} class={`max-w-64 gap-0.5 rounded-(--radius-item) ${FLOATING} px-2.5 py-1.5 transition-opacity duration-100 ease-out`} startingClass="opacity-0">
      <Text class="text-xs font-medium text-popover-foreground">{props.label}</Text>
      <If when={props.about}><Text class="text-xs leading-4 text-muted-foreground">{props.about}</Text></If>
    </Tooltip>
  );
}
