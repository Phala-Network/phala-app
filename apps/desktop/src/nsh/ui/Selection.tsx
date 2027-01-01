import { signal, Text, token, View, type ImageAsset, type JSX } from "nsh";
import { Radio, RadioGroup, Select as BaseSelect } from "nsh/base";
import { LIT_QUIET } from "./Button";
import { CONTROL, CONTROL_TEXT } from "./Field";
import { BrandMark } from "./Marks";
import { Hint } from "./Hint";
import { Icon } from "./Icon";
import { icons, type IconSource } from "./icons";
import { FLOATING, popup } from "./motion";
import { createSystemMenu, hasSystemMenu } from "./system-menu";

interface Option<T extends string> {
  value: T;
  label: string;
  icon?: IconSource;
  mark?: ImageAsset;
  /** More about it, as a tooltip. */
  hint?: string;
}

interface SelectionProps<T extends string> {
  label: string;
  value: T | undefined;
  options: readonly Option<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
}

export function Segmented<T extends string>(props: SelectionProps<T> & { iconOnly?: boolean; fullWidth?: boolean; /** Beside its label in a narrow popup. */ dense?: boolean }): JSX.Element {
  /** More than three go in twos, so that none is left alone in a line of its own where they do not fit. */
  const pairs = () => props.fullWidth || props.options.length < 4 ? [] : props.options.flatMap((_, at) => at % 2 ? [] : [props.options.slice(at, at + 2)]);
  /** Two by two, each as wide as the one above it. */
  const stacked = signal(false);
  const segment = (option: () => Option<T>) => (
    <Radio
      accessibilityLabel={option().label}
      tooltip={props.iconOnly || option().hint ? <Hint label={option().hint ?? option().label} /> : undefined}
      checked={props.value === option().value}
      disabled={props.disabled}
      onChange={() => {
        if (props.value !== option().value) props.onChange(option().value);
      }}
      class="group min-h-7 pointer-coarse:min-h-(--touch) flex-row items-center gap-1.5 justify-center rounded-(--radius-segment) checked:bg-segment-on checked:shadow-sm focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      classList={{
        "min-w-20 flex-1 px-1": !!props.fullWidth,
        "grow": pairs().length > 0,
        "basis-0": stacked(),
        "px-3": !props.fullWidth && !props.dense,
        "px-2": !!props.dense,
        "pointer-coarse:min-w-(--touch)": !!props.iconOnly,
        [LIT_QUIET]: props.value !== option().value,
      }}
    >
      <If when={option().mark}>{(mark) => <BrandMark source={mark()} selected={props.value === option().value} />}</If>
      <If when={option().icon}>
        {(source) => <View class={props.iconOnly ? "" : "hidden sm:flex"}>
          <Icon source={source()} size={props.iconOnly ? 16 : 14} color={token(props.value === option().value ? "segment-on-foreground" : "muted-foreground")} />
        </View>}
      </If>
      <If when={!props.iconOnly}>
        <Text class="text-sm" classList={{ "text-segment-on-foreground": props.value === option().value, "text-muted-foreground group-hover:text-foreground": props.value !== option().value }}>{option().label}</Text>
      </If>
    </Radio>
  );
  return (
    <RadioGroup accessibilityLabel={props.label} class="max-w-full flex-row flex-wrap rounded-(--radius-segmented) bg-segment p-0.5"
      classList={{ "w-full": !!props.fullWidth, "self-start": !props.fullWidth }}>
      <If when={pairs().length} else={<Each of={props.options} key={(option) => option.value}>{segment}</Each>}>
        <Each of={pairs()} key={([first]) => first!.value}>
          {(pair) => <View class="grow flex-row" onLayout={({ bounds }) => { if (pair()[0]!.value !== props.options[0]!.value) stacked.set(bounds.origin.y >= bounds.size.height); }}><Each of={pair()} key={(option) => option.value}>{segment}</Each></View>}
        </Each>
      </If>
    </RadioGroup>
  );
}

/** The field that opens a list, as high and in the colour of the fields beside it. */
export const PICKER = `${CONTROL} flex-row items-center gap-2 rounded-(--radius-field) border border-input bg-field px-3 hover:bg-control-hover active:bg-accent-active`;

/** The list of a select, which looks as a `Menu` does: a popup at its field, or a sheet from the bottom on phones. */
export const PICKER_LIST = {
  offset: 4,
  ...popup(`rounded-(--radius-popup) ${FLOATING} pb-[env(safe-area-inset-bottom)]`),
  backdropClass: "bg-neutral-950/40",
  searchClass: `${CONTROL} ${CONTROL_TEXT} border-b border-border px-3 text-popover-foreground placeholder:text-muted-foreground`,
  listClass: "p-1",
  itemClass: "group min-h-(--height-item) pointer-coarse:min-h-(--touch) justify-center rounded-(--radius-item) px-3 py-1.5 hover:bg-popover-accent focus:bg-popover-accent active:bg-accent-active",
} as const;

/** One choice, with a check at its end as in a `Menu`. */
export function PickerItem(props: { title: string; mark?: JSX.Element }): JSX.Element {
  return <View class="w-full flex-row items-center gap-2">
    {props.mark}
    <Text class="min-w-0 flex-auto truncate text-sm text-popover-foreground">{props.title}</Text>
    <View class="opacity-0 group-selected:opacity-100"><Icon source={icons.check} /></View>
  </View>;
}

interface SelectProps extends SelectionProps<string> {
  searchable?: boolean;
  placeholder?: string;
  /** Fits a toolbar: no label above it, and only as wide as its value. Screen readers still hear the label. */
  compact?: boolean;
  /** A field among others in a line, whose value says what it is about: no label above it. */
  inline?: boolean;
  // The trigger stays mounted between selections. Read its current value in the mark's binding.
  renderMark?: (value: () => string) => JSX.Element;
}

export function Select(props: SelectProps): JSX.Element {
  const selected = () => props.options.find((option) => option.value === props.value);
  const searchable = () => props.searchable ?? props.options.length > 8;
  const trigger = () => (
    // The arrow of a compact one is at the row's end, as switches and buttons are.
    <View class={`focus-visible:ring-2 focus-visible:ring-ring ${props.compact ? `${CONTROL} -mr-3 flex-row items-center gap-2 rounded-(--radius-control) px-3 ${LIT_QUIET}` : PICKER}`} classList={{ "opacity-50": !!props.disabled }}>
      <If when={props.value}>{(value) => props.renderMark?.(value)}</If>
      <Text class="min-w-0 shrink truncate text-sm text-foreground" classList={{ "flex-1 pointer-coarse:text-[16px]": !props.compact }}>{selected()?.label ?? props.placeholder ?? props.value ?? ""}</Text>
      <Icon source={icons.chevronDown} muted />
    </View>
  );
  // One to search in, or with pictures of its own, is more than that menu can do.
  if (hasSystemMenu && !searchable() && !props.renderMark) {
    const menu = createSystemMenu(() => props.options.map(({ value, label }) => ({ label, checked: value === props.value, onSelect: () => props.onChange(value) })));
    return (
      <View class="min-w-0 gap-3">
        <If when={!props.compact && !props.inline}><Text class="text-sm font-medium text-foreground">{props.label}</Text></If>
        <View ref={menu.ref} role="button" focusable disabled={props.disabled} accessibilityLabel={props.label} accessibilityValue={{ text: selected()?.label }} accessibilityState={{ expanded: menu.open() }}
          onPress={() => void menu.show()} class="rounded-(--radius-field) focus-visible:ring-2 focus-visible:ring-ring">
          {trigger()}
        </View>
      </View>
    );
  }
  return (
    <View class="min-w-0 gap-3">
      <If when={!props.compact && !props.inline}><Text class="text-sm font-medium text-foreground">{props.label}</Text></If>
      <BaseSelect
        accessibilityLabel={props.label}
        items={props.options.map((option) => ({ value: option.value, title: option.label }))}
        value={props.value}
        disabled={props.disabled}
        searchable={searchable()}
        onChange={({ value }) => props.onChange(value ?? "")}
        {...PICKER_LIST}
        align={props.compact ? "end" : "start"}
        popupClass={`min-w-40 ${PICKER_LIST.popupClass}`}
        trigger={trigger()}
        renderItem={(item) => <PickerItem title={item.title} mark={item.value ? props.renderMark?.(() => item.value) : undefined} />}
      />
    </View>
  );
}
