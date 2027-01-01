// Below the last reply: what the user may want to ask next. A press sends it.
import { Text, View } from "nsh";
import { PressTarget, LIT } from "../ui";
import { t } from "./i18n";

export interface OfferedQuestions {
  /** Those for this reply. */
  of: (reply: string) => readonly string[];
  disabled: () => boolean;
  ask: (question: string) => void;
}

export function NextQuestions(props: { offered: OfferedQuestions; reply: string }) {
  const texts = () => props.offered.of(props.reply);
  return (
    <If when={texts().length}>
      <View role="group" accessibilityLabel={t("next.title")} class="items-start gap-2 pb-3 pt-1">
        <Each of={texts()}>
          {(text) => (
            <PressTarget disabled={props.offered.disabled()} onPress={() => props.offered.ask(text())}
              class={`min-h-9 pointer-coarse:min-h-(--touch) max-w-full justify-center rounded-(--radius-control) border border-border px-3 py-1.5 ${LIT}`}>
              <Text class="text-sm leading-5 text-foreground">{text()}</Text>
            </PressTarget>
          )}
        </Each>
      </View>
    </If>
  );
}
