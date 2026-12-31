// NSH handles input, focus and accessibility. The theme supplies the visuals.
import { Text, token, View, type ImageAsset, type JSX, type ViewRef } from "nsh";
import { Button as BaseButton, type ButtonProps } from "nsh/base";
import { Hint } from "./Hint";
import { BrandMark } from "./Marks";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";

export type ButtonVariant = "primary" | "danger" | "outline" | "link" | "ghost";
export type ButtonSize = "xs" | "sm" | "md";

const FOCUS = "focus-visible:border-ring-gap focus-visible:ring-(length:--ring-width) focus-visible:ring-ring-control";

/** For clickable rows whose content and layout are owned by the page. */
export function PressTarget(props: ButtonProps) {
  return <BaseButton {...props} class={`focus-visible:ring-2 focus-visible:ring-ring ${props.class ?? ""}`} />;
}

const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-brand hover:bg-brand-hover active:bg-primary-active",
  danger: "bg-destructive/10 hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
  outline: "border-control-border bg-control hover:bg-control-hover active:bg-accent-active shadow-xs shadow-shadow-control",
  link: "",
  ghost: "hover:bg-muted active:bg-accent-active",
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
  xs: "h-6 gap-1 px-2.5 pointer-coarse:h-9",
  sm: "h-(--height-button) gap-1 px-3 pointer-coarse:h-(--touch)",
  md: "h-(--height-button-lg) gap-1.5 px-3 pointer-coarse:h-(--touch)",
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
      class={`group min-w-0 max-w-full ${props.wide ? "w-full" : ""} shrink-0 flex-row items-center justify-center rounded-(--radius-control) border border-transparent disabled:opacity-50 ${FOCUS} ${SIZE[size()]} ${VARIANT[variant()]}`}
    >
      <If when={props.loading} else={<>
        <If when={props.mark}>{(mark) => <BrandMark source={mark()} />}</If>
        <If when={props.icon}>{(icon) => <Icon source={icon()} size={iconSize()} color={iconColor()} />}</If>
      </>}>
        <View class="animate-spin motion-reduce:animate-none">
          <Icon source={icons.loaderCircle} size={iconSize()} color={iconColor()} />
        </View>
      </If>
      <Text class={`min-w-0 shrink truncate font-medium ${size() === "xs" ? "text-xs" : "text-sm"} ${LABEL[variant()]}`}>{props.label}</Text>
      <If when={props.trailingIcon}>{(icon) => <Icon source={icon()} size={size() === "xs" ? 12 : 14} color={iconColor()} />}</If>
    </BaseButton>
  );
}

const ICON_BUTTON_SIZE = { default: "size-(--height-composer) pointer-coarse:size-(--touch)", sm: "size-(--height-icon) pointer-coarse:size-(--touch)", xs: "size-6 pointer-coarse:size-9" } as const;

/** A round outline (or `ghost` or `primary`) button with only an icon; its label names it and is its tooltip, followed by what there is to know `about` it. A `primary` one is grey until there is something to do. */
export function IconButton(props: { label: string; about?: string; icon: IconSource; size?: keyof typeof ICON_BUTTON_SIZE; ghost?: boolean; primary?: boolean; disabled?: boolean; ref?: (node: ViewRef) => void; onPress: () => void }): JSX.Element {
  return (
    <BaseButton
      ref={props.ref}
      accessibilityLabel={props.label}
      accessibilityDescription={props.about}
      tooltip={<Hint label={props.label} about={props.about} />}
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={`shrink-0 items-center justify-center rounded-(--radius-icon) border border-transparent ${FOCUS} ${ICON_BUTTON_SIZE[props.size ?? "default"]} ${props.primary ? props.disabled ? "bg-accent" : VARIANT.primary : `disabled:opacity-50 ${props.ghost ? VARIANT.ghost : VARIANT.outline}`}`}
    >
      <Icon source={props.icon} size={props.size === "xs" ? 12 : 16} color={props.primary ? token(props.disabled ? "muted-foreground" : "brand-foreground") : undefined} />
    </BaseButton>
  );
}
