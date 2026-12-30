import { announce, keymap, platform, signal, Text, View, type ViewRef } from "nsh";
import { Button, Switch } from "../ui";
import { askKeys, choosing, shortcutOf, SUGGESTED } from "./ask-keys";
import { askOffer } from "./AskWindow";
import { t } from "./i18n";
import { SettingRow } from "./SettingRow";

/** Turns the ask window's keys on, and changes them. */
export function AskSetting() {
  /** Pressed, and the system's own. */
  const taken = signal<string>();
  let button: ViewRef | undefined;
  const label = (keys = askKeys.value()) => keymap.label(keys);
  const about = () => {
    if (choosing()) return taken() ? t("ask.system", { keys: label(taken()) }) : t(platform.os === "macos" ? "ask.howMac" : "ask.how");
    if (!askKeys.value()) return t("ask.off");
    if (platform.os === "linux") return t(askOffer() === "refused" ? "ask.refusedLinux" : "ask.aboutLinux", { keys: label() });
    return t(askOffer() === "refused" ? "ask.refused" : "ask.about", { keys: label() });
  };
  const choose = () => { taken.set(undefined); choosing.set(true); };
  const end = () => { choosing.set(false); requestAnimationFrame(() => button?.focus()); };
  return (
    <SettingRow title={t("ask.setting")} description={about()} wrap>
      <If when={askKeys.value()}>
        <If when={choosing()} else={<Button ref={(node) => { button = node; }} label={label()} accessibilityLabel={t("ask.change", { keys: label() })} onPress={choose} />}>
          <View ref={(field) => requestAnimationFrame(() => field.focus())} focusable role="button" accessibilityLabel={t("ask.press")} captureKeys="all"
            onKeyDown={(event) => {
              if (event.key === "Escape") return end();
              const pressed = shortcutOf(event);
              if (!pressed) return;
              if ("keys" in pressed) {
                askKeys.set(pressed.keys);
                return end();
              }
              taken.set(pressed.system);
              announce(about());
            }}
            onFocusOut={() => choosing.set(false)}
            class="h-(--height-button) justify-center rounded-(--radius-control) border border-ring px-3 ring-3 ring-ring/30">
            <Text class="text-sm text-muted-foreground">{t("ask.press")}</Text>
          </View>
        </If>
      </If>
      <Switch label={t("ask.setting")} checked={Boolean(askKeys.value())} onToggle={(on) => askKeys.set(on ? SUGGESTED : "")} />
    </SettingRow>
  );
}
