import { Text } from "nsh";
import { t } from "./i18n";
import type { VaultStore } from "./vault-store";

/** What the last action with the key to the chats could not do. */
export function VaultError(props: { vault: VaultStore }) {
  return <If when={props.vault.error()}>{(error) => <Text role="alert" class="text-center text-sm text-destructive">{t(`vault.error.${error()}`)}</Text>}</If>;
}
