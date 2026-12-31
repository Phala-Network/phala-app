// The key to the sample chats: every step answers as the service would, and nothing is made or sent.
import { batch, platform, signal } from "nsh";
import type { ChatSession, ChatSet, VaultState, VaultStore, VaultTrouble } from "../vault-store";
import { t } from "../i18n";
import { hasCodeForm } from "../service/recovery";
import { wait } from "./runs";

const CODE = "SAMP1-ECODE-N0TRE-A1234-56789A";
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const SETS: readonly ChatSet[] = [
  { id: "sample-new", createdOn: day(-40), usedOn: day(0), current: false, codeMadeAt: Date.now() - 40 * 86_400_000 },
  { id: "sample-old", createdOn: day(-400), usedOn: day(-120), current: false },
];

export type SampleVaultState = "new" | "locked" | "failed" | "tampered" | "stopped";

/** `CODE` and the passkey both open the first set. */
export function sampleVault(session: ChatSession): VaultStore & { show(state: SampleVaultState): void } {
  const error = signal<VaultTrouble | undefined>(undefined);
  const busy = signal(false);
  let sets = SETS;
  const locked = (): VaultState => sets.length ? { state: "locked", vaults: sets, hasCopy: false } : { state: "new" };
  const open = (id: string, extra: { canAddPasskey: boolean; codeMissing?: boolean; deletionStopped?: boolean }): VaultState =>
    ({ state: "open", session, vaults: sets.map((set) => ({ ...set, current: set.id === id })), codeMissing: false, ...extra });
  const state = signal<VaultState>(open("sample-new", { canAddPasskey: false }));
  const act = async (task: () => VaultTrouble | void) => {
    batch(() => { busy.set(true); error.set(undefined); });
    await wait(500, new AbortController().signal);
    batch(() => { busy.set(false); error.set(task() ?? undefined); });
  };
  const make = async () => state.set({ state: "saveCode", code: CODE });
  const amend = (change: Partial<Extract<VaultState, { state: "open" }>>) => {
    const current = state();
    if (current.state === "open") state.set({ ...current, ...change });
  };
  /** A code in place of the one before: the chats open anew with it. */
  let replacing = false;
  /** New chats have just begun with a passkey. */
  let begun = false;
  const skipPasskey = () => amend({ canAddPasskey: false });
  /** Makes another set, and opens it. */
  const begin = (extra: Parameters<typeof open>[1]) => {
    const id = `sample-${sets.length}`;
    sets = [...sets, { id, createdOn: day(0), usedOn: day(0), current: false }];
    state.set(open(id, extra));
  };
  return {
    show(next) {
      sets = next === "new" ? [] : SETS;
      state.set(next === "stopped" ? open("sample-new", { canAddPasskey: false, deletionStopped: true })
        : next === "failed" ? { state: "failed", check: "release", detail: t("demo.badRelease") }
        : next === "tampered" ? { state: "tampered" } : locked());
    },
    state, error, busy, canPasskey: signal(true),
    sharing: () => true,
    wayBack: () => {
      const current = state();
      return current.state !== "open" ? "unknown" : current.codeMissing ? "passkey" : "code";
    },
    hasPasskey: () => state().state === "locked",
    hasCode: () => state().state === "locked",
    retry: () => void state.set(locked()),
    readCopy: async () => {},
    onlyHere: () => false,
    deletionsWaiting: async () => 0,
    create: make, startNew: make,
    createWithPasskey: () => act(() => { begun = true; begin({ canAddPasskey: false, codeMissing: true }); }),
    codeAtHand: () => begun,
    offerCode: () => act(() => amend({ code: CODE })),
    codeSaved: () => act(() => {
      const current = state();
      if (replacing) amend({ session: { ...session }, code: undefined, canAddPasskey: platform.os === "web" });
      else if (current.state === "open") amend({ code: undefined, codeMissing: false, canAddPasskey: !current.codeMissing });
      else begin({ canAddPasskey: true });
      replacing = false;
    }),
    readWays: async () => {},
    replaceCode() { replacing = true; amend({ code: CODE }); },
    back() {
      begun = replacing = false;
      if (state().state === "open") amend({ code: undefined });
      else state.set(locked());
    },
    unlockWithCode: (text) => act(() => {
      if (text.trim().toUpperCase() !== CODE) return hasCodeForm(text) ? "wrongCode" : "malformedCode";
      state.set(open("sample-new", { canAddPasskey: true }));
    }),
    unlockWithPasskey: () => act(() => state.set(open("sample-new", { canAddPasskey: false }))),
    addPasskey: () => act(skipPasskey),
    skipPasskey,
    askDeletion: (id) => act(() => {
      sets = sets.map((set) => set.id === id ? { ...set, deletesOn: day(90) } : set);
      const current = state();
      state.set(current.state === "open" ? { ...current, vaults: current.vaults.map((set) => set.id === id ? { ...set, deletesOn: day(90) } : set) } : locked());
    }),
    deleteAll: () => act(() => {
      const current = state();
      if (current.state === "open") sets = sets.filter(({ id }) => !current.vaults.some((set) => set.current && set.id === id));
      state.set(locked());
    }),
  };
}
