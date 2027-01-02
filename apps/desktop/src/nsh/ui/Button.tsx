// NSH handles input, focus and accessibility. The theme supplies the visuals.
import { inputModality, signal, Text, token, View, type ImageAsset, type JSX, type ViewRef } from "nsh";
import { Button as BaseButton, type ButtonProps } from "nsh/base";
import { Hint } from "./Hint";
import { BrandMark } from "./Marks";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";
import { ICON } from "./platform";

export type ButtonVariant = "primary" | "danger" | "outline" | "link" | "ghost";
export type ButtonSize = "xs" | "sm" | "md";

const FOCUS = "focus-visible:border-ring-gap focus-visible:ring-(length:--ring-width) focus-visible:ring-ring-control";

/** How a row lights up under the pointer and while it is pressed, the same in every list. */
export const LIT = "hover:bg-accent active:bg-accent-active";
/** For places to go to, and the one that is open. See-through, as they stand on the sidebar, which may be the system's material. */
export const LIT_PLACE = "hover:bg-foreground/4 active:bg-foreground/10";
export const OPEN_PLACE = "bg-sidebar-accent";
/** For a quiet button. See-through, so that it shows on a lit row too. */
export const LIT_QUIET = "hover:bg-foreground/8 active:bg-foreground/15";

/**
 * A row that is pressed anywhere, with buttons of their own in it. The row
 * (`area` and `look`) answers the pointer; `Target`, somewhere in it, is its one
 * button for the keyboard and for screen readers. It knows of its own presses,
 * as in a browser `active:` also holds for a press on a button in it.
 */
export function pressRow(row: { label: () => string; onPress: () => void; state?: () => ButtonProps["accessibilityState"]; disabled?: () => boolean; /** For a place to go to, or one choice of several: whether it is the one. */ current?: () => boolean }) {
  const focused = signal(false);
  const pressed = signal(false);
  const release = () => pressed.set(false);
  const press = () => { if (!row.disabled?.()) row.onPress(); };
  return {
    // The menu that a resting finger opens takes the press over, without an `onPressUp`.
    area: { onPress: press, onPressDown: () => pressed.set(!row.disabled?.()), onPressUp: release, onTouchEnd: release, onTouchCancel: release, focusable: false, accessible: false } as const,
    look: () => ({
      "ring-2 ring-inset ring-ring": focused() && inputModality() === "keyboard",
      "bg-accent-active": pressed() && !row.current,
      "bg-foreground/10": pressed() && !!row.current,
      [OPEN_PLACE]: !pressed() && !!row.current?.(),
      "hover:bg-accent": !pressed() && !row.current,
      "hover:bg-foreground/4": !pressed() && !!row.current && !row.current(),
    }),
    Target: (props: { ref?: (node: ViewRef) => void }): JSX.Element => (
      <BaseButton ref={props.ref} accessibilityLabel={row.label()} accessibilityState={row.state?.()} disabled={row.disabled?.()} onPress={press} class="pointer-events-none absolute inset-0"
        onFocusIn={() => focused.set(true)} onFocusOut={() => focused.set(false)} />
    ),
  };
}

/** Around a control in a `pressRow` that can be disabled: NSH gives a press on a disabled one to what is around it. */
export function RowControl(props: { children: JSX.Element }): JSX.Element {
  return <View onPress={() => {}} focusable={false} accessible={false}>{props.children}</View>;
}

/** For clickable rows whose content and layout are owned by the page. */
export function PressTarget(props: ButtonProps) {
  return <BaseButton {...props} class={`focus-visible:ring-2 focus-visible:ring-ring ${props.class ?? ""}`} />;
}

const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-brand hover:bg-brand-hover active:bg-primary-active",
  danger: "bg-destructive/8 hover:bg-destructive/14 active:bg-destructive/20",
  // See-through, as it stands on notices and cards too.
  outline: "bg-foreground/10 hover:bg-foreground/15 active:bg-foreground/20",
  link: "",
  ghost: LIT_QUIET,
};

const LABEL: Record<ButtonVariant, string> = {
  primary: "text-brand-foreground",
  danger: "text-destructive",
  outline: "text-foreground",
  link: "text-success group-hover:underline",
  ghost: "text-foreground",
};

const ICON_COLOR = { primary: "brand-foreground", danger: "destructive", outline: "foreground", link: "success", ghost: "foreground" } as const;

// A finger needs the room of `--touch`, a pointer much less.
const SIZE: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 px-2.5 pointer-coarse:h-(--touch)",
  sm: "h-(--height-button) gap-1 px-4 pointer-coarse:h-(--touch)",
  md: "h-(--height-button-lg) gap-1.5 px-4 pointer-coarse:h-(--touch)",
};

/**
 * A labelled button: `outline` by default, `primary` for the main action,
 * `danger` for a destructive one, `ghost` and `link` for quiet ones. While
 * `loading` it is busy and refuses presses, a spinner in place of its icon.
 */
export function Button(props: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  loading?: boolean;
  accessibilityLabel?: string;
  icon?: IconSource;
  mark?: ImageAsset;
  trailingIcon?: IconSource;
  /** As wide as what it is in, for buttons below each other. */
  wide?: boolean;
  ref?: (node: ViewRef) => void;
}): JSX.Element {
  const variant = () => props.variant ?? "outline";
  const size = () => props.size ?? "sm";
  const iconSize = () => (size() === "xs" ? 12 : 16);
  const iconColor = () => token(ICON_COLOR[variant()]);
  return (
    <BaseButton
      ref={props.ref}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      disabled={props.disabled || props.loading}
      busy={props.loading}
      onPress={() => props.onPress()}
      class={`group min-w-0 max-w-full ${props.wide ? "w-full" : ""} shrink-0 flex-row items-center justify-center rounded-(--radius-control) border border-transparent disabled:opacity-50 transition duration-150 ease-out motion-safe:active:scale-[0.97] ${FOCUS} ${SIZE[size()]} ${VARIANT[variant()]}`}
    >
      <If when={props.loading} else={<>
        <If when={props.mark}>{(mark) => <BrandMark source={mark()} />}</If>
        <If when={props.icon}>{(icon) => <Icon source={icon()} size={iconSize()} color={iconColor()} />}</If>
      </>}>
        <View class="animate-spin motion-reduce:animate-none">
          <Icon source={icons.loaderCircle} size={iconSize()} color={iconColor()} />
        </View>
      </If>
      <Text class={`min-w-0 shrink truncate ${variant() === "ghost" ? "" : "font-medium"} ${size() === "xs" ? "text-xs" : "text-sm"} ${LABEL[variant()]}`}>{props.label}</Text>
      <If when={props.trailingIcon}>{(icon) => <Icon source={icon()} size={size() === "xs" ? 12 : 14} color={iconColor()} />}</If>
    </BaseButton>
  );
}

// The smallest one takes a finger beyond the 24 px it has in its line, by `--touch-over` on each side.
const ICON_BUTTON_SIZE = { default: "size-(--height-composer) pointer-coarse:size-(--touch)", sm: "size-(--height-icon) pointer-coarse:size-(--touch)", xs: "size-6 pointer-coarse:size-(--touch) pointer-coarse:-m-(--touch-over)" } as const;

/** A round outline (or `ghost` or `primary`) button with only an icon; its label names it and is its tooltip, followed by what there is to know `about` it. A `primary` one is grey until there is something to do. */
export function IconButton(props: { label: string; about?: string; icon: IconSource; size?: keyof typeof ICON_BUTTON_SIZE; ghost?: boolean; /** For one of several that accompany something. */ muted?: boolean; primary?: boolean; disabled?: boolean; ref?: (node: ViewRef) => void; onPress: () => void }): JSX.Element {
  return (
    <BaseButton
      ref={props.ref}
      accessibilityLabel={props.label}
      accessibilityDescription={props.about}
      tooltip={<Hint label={props.label} about={props.about} />}
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={`shrink-0 items-center justify-center rounded-(--radius-icon) border border-transparent transition duration-150 ease-out motion-safe:active:scale-[0.97] ${FOCUS} ${ICON_BUTTON_SIZE[props.size ?? "default"]} ${props.primary ? props.disabled ? "bg-accent" : VARIANT.primary : `disabled:opacity-50 ${props.ghost ? VARIANT.ghost : "border-control-border bg-control hover:bg-control-hover active:bg-accent-active shadow-[0_2px_8px_rgba(0,0,0,0.08)]"}`}`}
    >
      <Icon source={props.icon} size={props.size === "xs" ? 14 : props.muted ? 16 : ICON} color={props.primary ? token(props.disabled ? "muted-foreground" : "brand-foreground") : props.muted ? token("muted-foreground") : undefined} />
    </BaseButton>
  );
}

/** The arrow behind the name of a `pressRow` that has something below it. It alone shows and hides that; the row goes to its page. The label names what is below, the state says whether it shows. */
export function FoldButton(props: { label: string; open: boolean; onToggle: () => void }): JSX.Element {
  return (
    // With a mouse its chevron stands as close to the name as one without a button.
    <View class="-ml-1.5 pointer-coarse:ml-0">
      <BaseButton accessibilityLabel={props.label} accessibilityState={{ expanded: props.open }} tooltip={<Hint label={props.label} />} onPress={() => props.onToggle()}
        class={`items-center justify-center rounded-(--radius-icon) border border-transparent ${FOCUS} ${ICON_BUTTON_SIZE.xs} ${VARIANT.ghost}`}>
        <Icon source={props.open ? icons.chevronDown : icons.chevronRight} size={12} muted />
      </BaseButton>
    </View>
  );
}
