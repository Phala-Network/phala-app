import { Text } from "nsh";
import { t } from "./i18n";
import type { VaultStore } from "./vault-store";

/** What is wrong with the code that was typed. It is told at the field. */
export const codeError = (vault: VaultStore) => {
  const error = vault.error();
  return error === "wrongCode" || error === "malformedCode" ? t(`vault.error.${error}`) : undefined;
};

/** What the last action with the key to the chats could not do. */
export function VaultError(props: { vault: VaultStore }) {
  return <If when={codeError(props.vault) ? undefined : props.vault.error()}>{(error) => <Text role="alert" class="text-center text-sm text-destructive">{t(`vault.error.${error()}`)}</Text>}</If>;
}
