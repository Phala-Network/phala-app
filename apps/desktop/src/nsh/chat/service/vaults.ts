// A user's vaults at the service. SPEC.md §2 "Vaults" has the rules a client keeps.
import { ChatError } from "../engine/types";
import type { Bytes } from "./bytes";
import { Unanswered } from "./channel";
import { type AccountKey, accessSecret, holdKey, type KeyWrap } from "./keys";
import { refusedWith, type Service, shutOut } from "./service";

/** With the time at which the service stored it. Absent from an older service. */
type StoredWrap = KeyWrap & { created_at?: string };

export interface Vault {
  id: string;
  /** Days, such as `2026-12-30`, in UTC. */
  createdOn: string;
  usedOn: string;
  /** Somebody asked to delete it without its key. Using it cancels that. */
  deletesOn?: string;
  keyVersion: number;
  wraps: readonly StoredWrap[];
}

const REPLACE_TRIES = 3;

interface Page {
  more: boolean;
  /** Absent from a service that is older than sharing. */
  sharing?: boolean;
  vaults: { id: string; created_on: string; used_on: string; deletes_on?: string; key_version: number; wraps: StoredWrap[] }[];
}

/** The oldest first, and whether the service offers links to copies of chats. */
export async function listVaults(service: Service): Promise<{ vaults: Vault[]; sharing: boolean }> {
  const vaults: Vault[] = [];
  for (let query = ""; ;) {
    const page = await service.ask<Page>({ method: "GET", path: `/v1/vaults${query}` });
    vaults.push(...page.vaults.map((vault): Vault => ({
      id: vault.id, createdOn: vault.created_on, usedOn: vault.used_on, deletesOn: vault.deletes_on, keyVersion: vault.key_version, wraps: vault.wraps,
    })));
    if (!page.more || !page.vaults.length) return { vaults: vaults.sort((one, other) => one.createdOn.localeCompare(other.createdOn)), sharing: page.sharing === true };
    query = `?after=${vaults.at(-1)!.id}`;
  }
}

/** For the trial: ties one of its places to this account. Refuses like everything else, with `notInvited`. */
export const useInvitation = (service: Service, code: string): Promise<void> =>
  service.send({ method: "PUT", path: "/v1/invitation", body: { code: code.trim() } });

/** A key that this device made itself, never one that came from the service. */
export async function makeVault(service: Service, id: string, raw: Bytes, wraps: readonly KeyWrap[], seen: readonly Vault[]): Promise<AccountKey> {
  const key = await holdKey(raw, { vault: id, version: 1 });
  const { verifier } = await accessSecret(key);
  await service.send({ method: "PUT", path: `/v1/vaults/${id}`, body: { access_verifier: verifier, wraps, seen: seen.map((vault) => vault.id) } });
  return key;
}

/** The service answered for another vault than the key's. */
export class Tampered extends Error {}

/** The service says of this very vault that it was deleted. Only who had its key is told so. */
const saysDeleted = (error: unknown, key: AccountKey) => refusedWith(error, "vaultDeleted") && error.answer.vault === key.vault;

/**
 * What the service says of this key: it opens its vault, the vault was deleted, or
 * neither. `locked` never means deleted: the key was replaced, or the service does not
 * know the vault, as after an older state of it was restored.
 */
export async function standingOf(service: Service, key: AccountKey): Promise<"open" | "deleted" | "locked"> {
  try {
    const { id } = await service.ask<{ id: string }>({ method: "GET", path: "/v1/vault", secret: (await accessSecret(key)).secret });
    if (id !== key.vault) throw new Tampered("The service answered for another vault.");
    return "open";
  } catch (error) {
    if (saysDeleted(error, key)) return "deleted";
    if (shutOut(error)) return "locked";
    throw error;
  }
}

/** The first vault that `open` gets a key out of and the service then accepts. One that fails does not keep the others from being tried. */
export async function unlock(service: Service, vaults: readonly Vault[], open: (vault: Vault) => Promise<Bytes | undefined>): Promise<{ key: AccountKey; raw: Bytes } | undefined> {
  let failure: ChatError | undefined;
  for (const vault of vaults) {
    const raw = await open(vault);
    if (!raw) continue;
    const key = await holdKey(raw, { vault: vault.id, version: vault.keyVersion });
    try {
      if (await standingOf(service, key) === "open") return { key, raw };
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return undefined;
}

/**
 * Puts a new key in the place of the vault's key. Only `wraps` open the vault then: no
 * earlier code or passkey, and no other device. `wrapFor` wraps the key of every chat.
 */
export async function replaceKey(service: Service, key: AccountKey, raw: Bytes, wraps: readonly KeyWrap[], wrapFor: (next: AccountKey) => Promise<Record<string, string>>): Promise<AccountKey> {
  const next = await holdKey(raw, { vault: key.vault, version: key.version + 1 });
  const [{ secret }, { verifier }] = await Promise.all([accessSecret(key), accessSecret(next)]);
  for (let tries = 1; ; tries++) {
    const chat_keys = await wrapFor(next);
    try {
      await service.send({ method: "PUT", path: `/v1/keys/${next.version}`, secret, body: { access_verifier: verifier, wraps, chat_keys } });
      return next;
    } catch (error) {
      // Another device made or deleted a chat meanwhile.
      if (!refusedWith(error, "conflict") || tries === REPLACE_TRIES) throw error;
    }
  }
}

export const askDeletion = async (service: Service, vault: string): Promise<string> =>
  (await service.ask<{ deletes_on: string }>({ method: "POST", path: `/v1/vaults/${vault}/deletion` })).deletes_on;

/** At once, and for good. False when nobody can tell whether it is deleted, as the answer was lost. */
export async function deleteVault(service: Service, key: AccountKey): Promise<boolean> {
  const { secret } = await accessSecret(key);
  const attempt = () => service.send({ method: "DELETE", path: "/v1/vault", secret, once: true }).catch((error) => {
    if (!saysDeleted(error, key)) throw error;
  });
  try {
    await attempt();
    return true;
  } catch (error) {
    if (!(error instanceof Unanswered || error instanceof ChatError && error.kind === "interrupted")) throw error;
  }
  try {
    await attempt();
    return true;
  } catch {
    return false;
  }
}

export const addWrap = async (service: Service, key: AccountKey, wrap: KeyWrap) =>
  service.send({ method: "PUT", path: `/v1/keys/${key.version}/wraps/${wrap.id}`, secret: (await accessSecret(key)).secret, body: wrap });
