// The question before signing out, with everything that it can say or with the least, for tests. Turning off the links fails the first time.
import { signal, Text, View } from "nsh";
import { Button } from "../../ui";
import type { AccountStore } from "../account-store";
import { start } from "../app/start";
import type { SharedLinks } from "../share/links";
import { askSignOut, type Leaving, SignOutSheet } from "../sign-out";
import type { VaultStore, WayBack } from "../vault-store";

const said = signal("nothing");
const leaving = signal<Leaving | undefined>(undefined);
let broken = true;

const ask = async (all: boolean, way: WayBack = all ? "none" : "code") => leaving.set(await askSignOut({
  accounts: {
    account: () => undefined, clearsAllCopies: all, otherAccounts: async () => all ? 2 : 0,
    signOut: async (everyone?: boolean) => { said.set(`${said()}, signed out${everyone ? " everywhere" : ""}`); leaving.set(undefined); },
  } as Partial<AccountStore> as AccountStore,
  vault: {
    state: () => ({ state: "open" }), wayBack: () => way, onlyHere: () => all, deletionsWaiting: async () => all ? 2 : 0, sharing: () => true,
  } as Partial<Record<keyof VaultStore, unknown>> as VaultStore,
  links: {
    fresh: async () => !all, active: () => all ? [{ id: "link" }] : [],
    endAll: async () => {
      if (broken) { broken = false; throw new Error("No connection."); }
      said.set(`${said()}, links off`);
    },
  } as Partial<Record<keyof SharedLinks, unknown>> as SharedLinks,
  unsent: all, onSaveCode: () => said.set(`${said()}, code`),
}));

void start(() => (
  <View class="gap-2 p-4">
    <Text>{`Done: ${said()}`}</Text>
    <Button label="Ask everything" onPress={() => void ask(true)} />
    <Button label="Ask the least" onPress={() => void ask(false)} />
    <Button label="Ask without a recovery code" onPress={() => void ask(false, "passkey")} />
    <If when={leaving()}>{(question) => <SignOutSheet leaving={question()} onClose={() => leaving.set(undefined)} />}</If>
  </View>
));
