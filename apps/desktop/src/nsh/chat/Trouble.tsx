import { Text, View } from "nsh";
import { Button, icons } from "../ui";
import { t } from "./i18n";

/** What could not be read or saved, and below it the way to try again, where there is one. */
export function Trouble(props: { text: string; onAgain?: () => void }) {
  return (
    <View role="alert" class="items-start gap-2">
      <Text class="text-sm leading-5 text-foreground">{props.text}</Text>
      <If when={props.onAgain}>{(again) => <Button size="xs" label={t("common.tryAgain")} icon={icons.rotateCw} onPress={() => again()()} />}</If>
    </View>
  );
}
