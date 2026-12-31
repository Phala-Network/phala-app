import { Text, View } from "nsh";
import type { AccountStore } from "./account-store";
import { t } from "./i18n";

/** The code of the sign-in that waits. A page with another one is not this app's (RFC 8628 section 3.3.1). */
export function SignInCode(props: { account: AccountStore }) {
  return (
    <If when={props.account.code()}>{(code) => (
      <View class="flex-row flex-wrap items-center gap-x-2">
        <Text class="text-sm text-muted-foreground">{t("signIn.code")}</Text>
        <Text class="select-text font-mono text-sm font-medium text-foreground">{code()}</Text>
      </View>
    )}</If>
  );
}
