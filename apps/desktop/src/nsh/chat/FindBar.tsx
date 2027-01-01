import { effect, keymap, signal, Text, View, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { Icon, IconButton, icons } from "../ui";
import { t } from "./i18n";

export interface FindField {
  focus: () => void;
}

/** What to find in the open chat, and which match is shown. */
export function FindBar(props: {
  query: string;
  /** It was asked for here, and not by a search through all chats. */
  autoFocus: boolean;
  onChange: (query: string) => void;
  /** Counted from 1; 0 without a match. */
  index: number;
  count: number;
  onStep: (step: number) => void;
  onClose: () => void;
  onField: (field: FindField) => void;
}) {
  let input: InputRef | undefined;
  const focused = signal(false);
  effect(() => {
    if (!focused()) return;
    keymap.bind("escape", props.onClose, { when: "always" });
    keymap.bind("shift+enter", () => props.onStep(-1), { when: "always" });
  });
  props.onField({ focus: () => { input?.focus(); input?.setSelection(0, props.query.length); } });
  const count = () => props.query.trim() ? props.count ? t("find.count", { index: props.index, count: props.count }) : t("find.none") : "";
  return (
    <View role="group" accessibilityLabel={t("find.title")}
      class="mx-3.5 mb-1 h-12 flex-row items-center gap-0.5 rounded-(--radius-popup) bg-muted pl-4 pr-2">
      <Icon source={icons.search} muted />
      <Input ref={input} autoFocus={props.autoFocus} accessibilityLabel={t("find.title")} placeholder={t("find.title")} value={props.query} onChange={({ value }) => props.onChange(value)}
        autoCapitalize="none" autoCorrect={false} submitBehavior="submit" onSubmit={() => props.onStep(1)}
        onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
        class="ml-2 h-10 min-w-0 flex-1 text-sm pointer-coarse:text-[16px] text-foreground placeholder:text-muted-foreground" />
      <Text accessibilityLiveRegion="polite" class="px-1.5 text-xs text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{count()}</Text>
      <IconButton ghost size="sm" label={t("find.previous")} icon={icons.chevronUp} disabled={!props.count} onPress={() => props.onStep(-1)} />
      <IconButton ghost size="sm" label={t("find.next")} icon={icons.chevronDown} disabled={!props.count} onPress={() => props.onStep(1)} />
      <IconButton ghost size="sm" label={t("common.close")} icon={icons.x} onPress={props.onClose} />
    </View>
  );
}
