// The key to the sample chats: every step answers as the service would, and nothing is made or sent.
import { batch, signal } from "nsh";
import type { ChatSession, ChatSet, VaultState, VaultStore, VaultTrouble } from "../vault-store";
import { wait } from "./runs";

const CODE = "SAMP1-ECODE-N0TRE-A1234-56789A";
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const SETS: readonly ChatSet[] = [
  { id: "sample-new", createdOn: day(-40), usedOn: day(0), current: false },
  { id: "sample-old", createdOn: day(-400), usedOn: day(-120), current: false },
];

/** `CODE` and the passkey both open the first set. */
export function sampleVault(session: ChatSession, first: Exclude<VaultState["state"], "open"> | "stopped"): VaultStore {
  const error = signal<VaultTrouble | undefined>(undefined);
  const busy = signal(false);
  let sets = first === "new" ? [] : SETS;
  const locked = (): VaultState => sets.length ? { state: "locked", vaults: sets } : { state: "new" };
  const open = (id: string, extra: { canAddPasskey: boolean; deletionStopped?: boolean }): VaultState =>
    ({ state: "open", session, vaults: sets.map((set) => ({ ...set, current: set.id === id })), ...extra });
  const start = (): VaultState => {
    if (first === "stopped") return open("sample-new", { canAddPasskey: false, deletionStopped: true });
    if (first === "failed") return { state: "failed", detail: "Sample failure: this measurement is not on the release list." };
    if (first === "saveCode") return { state: "saveCode", code: CODE };
    return first === "new" || first === "locked" ? locked() : { state: first };
  };
  const state = signal<VaultState>(start());
  const act = async (task: () => VaultTrouble | void) => {
    batch(() => { busy.set(true); error.set(undefined); });
    await wait(500, new AbortController().signal);
    batch(() => { busy.set(false); error.set(task() ?? undefined); });
  };
  const make = () => state.set({ state: "saveCode", code: CODE });
  const skipPasskey = () => {
    const current = state();
    if (current.state === "open") state.set({ ...current, canAddPasskey: false });
  };
  return {
    state, error, busy, canPasskey: signal(true),
    hasPasskey: () => state().state === "locked",
    retry: () => void state.set(locked()),
    create: make, startNew: make,
    codeSaved: () => act(() => {
      const id = `sample-${sets.length}`;
      sets = [...sets, { id, createdOn: day(0), usedOn: day(0), current: false }];
      state.set(open(id, { canAddPasskey: true }));
    }),
    back: () => state.set(locked()),
    unlockWithCode: (text) => act(() => {
      if (text.trim().toUpperCase() !== CODE) return "wrongCode";
      state.set(open("sample-new", { canAddPasskey: false }));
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
