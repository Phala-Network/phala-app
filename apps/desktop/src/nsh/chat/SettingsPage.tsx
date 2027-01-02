// The settings on a page or in a window, and the sheets that open from them.
import { signal } from "nsh";
import type { Account, AccountStore } from "./account-store";
import { ImportSheet } from "./ImportSheet";
import { MemorySheet } from "./MemorySheet";
import { RemovedSheet } from "./RemovedSheet";
import { PayerSheet } from "./Payers";
import { RecoveryCodeSheet } from "./RecoveryCode";
import { ChatSettings, type ChatSettingsProps, type SettingsPart } from "./SettingsSheet";
import { LinksSheet } from "./share/LinksSheet";
import { ArchiveSheet, BinSheet } from "./ShelfSheet";
import { type Leaving, SignOutSheet } from "./sign-out";
import type { ChatStore } from "./store";
import type { VaultStore } from "./vault-store";

/** The sheet of one part, or what is remembered, which opens from a reply. */
export function SettingsPartSheet(props: { part: SettingsPart | "memory" | undefined; store: ChatStore; accounts: AccountStore; account: Account; vault?: VaultStore; /** A chat was chosen in a list. */ onChosen: () => void; /** The recovery code was put off. */ onLater?: () => void; /** The code is to be saved first. */ onSaveCode?: () => void; onClose: () => void }) {
  const { store } = props;
  const codeMissing = () => { const state = props.vault?.state(); return state?.state === "open" && state.codeMissing; };
  return <>
    <If when={props.part === "memory"}><MemorySheet store={store} onClose={props.onClose} /></If>
    <If when={props.part === "removed"}><RemovedSheet store={store} onClose={props.onClose} /></If>
    <If when={props.part === "links"}><LinksSheet store={store} onClose={props.onClose} /></If>
    <If when={props.part === "archive"}><ArchiveSheet store={store} onChosen={props.onChosen} onClose={props.onClose} /></If>
    <If when={props.part === "bin"}><BinSheet store={store} onChosen={props.onChosen} onClose={props.onClose} /></If>
    <If when={props.part === "import"}><ImportSheet store={store} account={props.account} codeMissing={codeMissing()} onSaveCode={props.onSaveCode} onClose={props.onClose} /></If>
    <If when={props.part === "payer"}><PayerSheet store={props.accounts} account={props.account} onClose={props.onClose} /></If>
    <If when={props.part === "code" ? props.vault : undefined}>{(vault) => <RecoveryCodeSheet vault={vault()} saveFile={store.saveFile} copySecret={store.copySecret} onLater={props.onLater} onClose={props.onClose} />}</If>
  </>;
}

/** The settings where they stay behind their sheets. All of these, and the question before signing out, show in the window of the settings. */
export function SettingsPage(props: Omit<ChatSettingsProps, "onOpen" | "onSignOut" | "list"> & { askLeaving: (onSaveCode: () => void) => Promise<Leaving | undefined>; onChosen: () => void; onLater?: () => void }) {
  const part = signal<SettingsPart | undefined>(undefined);
  const leaving = signal<Leaving | undefined>(undefined);
  return <>
    <ChatSettings {...props} onOpen={part.set} onSignOut={() => void props.askLeaving(() => part.set("code")).then(leaving.set)} />
    <SettingsPartSheet part={part()} store={props.store} accounts={props.accounts} account={props.account} vault={props.vault} onChosen={props.onChosen} onLater={props.onLater} onSaveCode={() => part.set("code")} onClose={() => part.set(undefined)} />
    <If when={leaving()}>{(question) => <SignOutSheet leaving={question()} onClose={() => leaving.set(undefined)} />}</If>
  </>;
}
