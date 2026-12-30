// Bare, for the browser run until the designed page replaces it.
import { signal, Text, View } from "nsh";
import { Button, Field } from "../ui";
import type { AccountStore } from "./account-store";
import type { VaultStore } from "./vault-store";

export function VaultPage(props: { vault: VaultStore; accounts: AccountStore }) {
  const { vault } = props;
  const code = signal("");
  const at = () => vault.state();
  const detail = () => { const state = at(); return state.state === "failed" ? state.detail : ""; };
  const saving = () => { const state = at(); return state.state === "saveCode" ? state.code : undefined; };
  return (
    <View class="flex-1 items-center justify-center gap-3 bg-background p-4">
      <Text class="text-foreground">{`State: ${at().state} ${detail()}`}</Text>
      <If when={vault.error()}>{(error) => <Text class="text-destructive">{`Trouble: ${error()}`}</Text>}</If>
      <If when={at().state === "new"}><Button label="Create" onPress={() => vault.create()} /></If>
      <If when={saving()}>
        {(value) => <>
          <Text class="text-foreground">{value()}</Text>
          <Button label="I saved it" disabled={vault.busy()} onPress={() => void vault.codeSaved()} />
        </>}
      </If>
      <If when={at().state === "locked"}>
        <Field label="Recovery code" value={code()} onChange={code.set} />
        <Button label="Unlock" disabled={vault.busy()} onPress={() => void vault.unlockWithCode(code())} />
        <If when={vault.hasPasskey()}><Button label="Use passkey" disabled={vault.busy()} onPress={() => void vault.unlockWithPasskey()} /></If>
        <Button label="Start new" onPress={() => vault.startNew()} />
      </If>
      <If when={at().state === "open"}>
        <Button label="Add passkey" disabled={vault.busy()} onPress={() => void vault.addPasskey()} />
        <Button label="Not now" onPress={() => vault.skipPasskey()} />
      </If>
      <Button label="Sign out" onPress={() => void props.accounts.signOut()} />
      <If when={at().state === "unreachable" || at().state === "failed"}><Button label="Try again" onPress={() => vault.retry()} /></If>
    </View>
  );
}
