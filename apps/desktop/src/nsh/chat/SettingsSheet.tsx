import { signal, Text, View, type JSX } from "nsh";
import { Input } from "nsh/base";
import { SERVICE_PROVIDERS } from "../../shared/contracts";
import { Button, icons, Section, Segmented, Select, Sheet } from "../ui";
import { type Account, type AccountStore, allowance } from "./account-store";
import { AccountAvatar } from "./Account";
import { deleteAll, exportAll } from "./dialogs";
import type { ChatStore } from "./store";

export type Appearance = "system" | "light" | "dark";

/** The app's look, which the host app keeps. */
export interface AppearanceSetting {
  value: () => Appearance;
  set: (value: Appearance) => void;
}

const MAX_INSTRUCTIONS = 4000;

export function SettingsSheet(props: {
  store: ChatStore;
  accounts: AccountStore;
  account: Account;
  appearance: AppearanceSetting;
  onClose: () => void;
}) {
  const { store } = props;
  const instructions = signal(store.settings().instructions);
  const changed = () => instructions().trim() !== store.settings().instructions;
  const saved = signal(false);
  const empty = () => !store.conversations().length;
  return (
    <Sheet open title="Settings" onClose={props.onClose}>
      <View class="gap-6">
        <Section title="Account">
          <Row title={props.account.name} description={[SERVICE_PROVIDERS[props.account.provider].label, props.account.email].filter(Boolean).join(" · ")}
            mark={<AccountAvatar account={props.account} />}>
            <Button label="Sign out" onPress={() => { props.onClose(); void props.accounts.signOut(); }} />
          </Row>
          <Row title="Workspace">
            <View class="max-w-48 items-end">
              <Select compact label="Workspace" value={props.account.workspaceId}
                options={props.account.workspaces.map(({ id, name }) => ({ value: id, label: name }))}
                onChange={(id) => void props.accounts.useWorkspace(id)} />
            </View>
          </Row>
          <Row title="Plan and credit" description={allowance(props.account)} last>
            <Button label="Billing" onPress={() => void props.accounts.openBilling()} />
          </Row>
        </Section>
        <Section plain title="Custom instructions">
          <View class="gap-2">
            <Text class="px-0.5 text-sm text-muted-foreground">What every reply should know about you, or how it should be written. Sent encrypted with each message.</Text>
            <Input multiline accessibilityLabel="Custom instructions" placeholder="For example: I am a teacher. Keep answers short, and use metric units."
              value={instructions()} maxLength={MAX_INSTRUCTIONS} onChange={({ value }) => { instructions.set(value); saved.set(false); }}
              class="h-28 rounded-(--radius-group) border border-input bg-card px-3 py-2 text-sm leading-5 text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30" />
            <View class="flex-row justify-end">
              <Button variant="primary" label={saved() ? "Saved" : "Save"} disabled={!changed()} onPress={() => { store.engine.setInstructions(instructions()); saved.set(true); }} />
            </View>
          </View>
        </Section>
        <Section title="Appearance">
          <Row title="Theme" last>
            <Segmented iconOnly label="Theme" value={props.appearance.value()} onChange={props.appearance.set} options={[
              { value: "system", label: "System", icon: icons.monitor },
              { value: "light", label: "Light", icon: icons.sun },
              { value: "dark", label: "Dark", icon: icons.moon },
            ]} />
          </Row>
        </Section>
        <Section title="Data">
          <If when={store.saveFile}>
            <Row title="Export all chats" description="Saves every chat as one JSON file. The file is not encrypted.">
              <Button label="Export" icon={icons.download} disabled={empty()} onPress={() => void exportAll(store)} />
            </Row>
          </If>
          <Row title="Delete all chats" description="Removes every chat of this account from this device." last>
            <Button variant="danger" label="Delete All" disabled={empty()} onPress={() => void deleteAll(store)} />
          </Row>
        </Section>
      </View>
    </Sheet>
  );
}

function Row(props: { title: string; description?: string; mark?: JSX.Element; last?: boolean; children?: JSX.Element }) {
  return (
    <View class="min-h-(--height-row) flex-row items-center gap-3 px-4 py-2.5" classList={{ "border-b border-border": !props.last }}>
      {props.mark}
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-foreground">{props.title}</Text>
        <If when={props.description}><Text class="text-xs leading-4 text-muted-foreground">{props.description}</Text></If>
      </View>
      {props.children}
    </View>
  );
}
