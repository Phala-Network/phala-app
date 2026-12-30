// Which releases of the service and the gateway this app accepts: those on the
// signed list, as long as it holds. services/chat/SPEC.md §6 has the rules.
import { type ListedReleases, NotVerified, type Releases, type SealedChannel } from "./channel";

const DAY = 24 * 60 * 60 * 1000;
/** After a list that could not be read, while the last one still holds. */
const RETRY = 10 * 60 * 1000;

export interface AcceptedReleases {
  /** Those of now. The same object as long as nothing changed. */
  now(): Promise<Releases>;
  /** Looks for a newer list, as before a release is refused. Whether it says something else. */
  renew(): Promise<boolean>;
}

/** Named one by one, for a test. */
export const fixedReleases = (releases: Releases): AcceptedReleases => ({ now: async () => releases, renew: async () => false });

/** `read` gives a list only if it holds, and may give the last one when there is no newer one to get. Else it throws a `ChatError`. */
export function listedReleases(read: () => Promise<ListedReleases>, clock = Date.now): AcceptedReleases {
  let last: ListedReleases | undefined;
  let next = 0;
  let reading: Promise<void> | undefined;
  const look = () => reading ??= (async () => {
    try {
      const { expires, ...found } = await read();
      const { expires: _, ...known } = last ?? { expires: 0 };
      if (last && JSON.stringify(found) === JSON.stringify(known)) last.expires = expires;
      else last = { ...found, expires };
      next = clock() + DAY;
    } catch (error) {
      next = clock() + RETRY;
      throw error;
    } finally {
      reading = undefined;
    }
  })();
  const holds = () => last && clock() < last.expires ? last : undefined;
  return {
    async now() {
      if (!holds() || clock() >= next) await look().catch((error) => {
        if (!holds()) throw error;
      });
      return last!;
    },
    async renew() {
      const before = last;
      await look().catch(() => {});
      return last !== before;
    },
  };
}

/** Why the gateway of a receipt proves nothing, by the releases accepted now. `check` may be asked twice. */
export async function refuted(accepted: AcceptedReleases, check: (gateway: Releases["gateway"]) => Promise<string | undefined>): Promise<string | undefined> {
  const found = async () => {
    const { gateway } = await accepted.now();
    if (!gateway.length) throw new NotVerified("No version of the gateway is on the signed list.");
    return check(gateway);
  };
  const reason = await found();
  return reason && await accepted.renew() ? found() : reason;
}

/** Accepts what is on the list now. When that changes, the service has to prove itself again. */
export function listedChannel(accepted: AcceptedReleases, open: (releases: Releases) => SealedChannel): SealedChannel {
  let opened: { releases: Releases; channel: SealedChannel } | undefined;
  const channel = async () => {
    const releases = await accepted.now();
    if (!releases.service.length) throw new NotVerified("No version of the chat service is on the signed list.", [{ id: "release", passed: false }]);
    if (opened?.releases !== releases) opened = { releases, channel: open(releases) };
    return opened.channel;
  };
  /** Nothing was sent to a release that is not listed, so the request may go again. */
  const asked = async <T>(ask: (channel: SealedChannel) => Promise<T>): Promise<T> => {
    try {
      return await ask(await channel());
    } catch (error) {
      if (!(error instanceof NotVerified) || error.check !== "release" || !await accepted.renew()) throw error;
      return ask(await channel());
    }
  };
  return {
    async confirm(signal, report) {
      let told = () => {};
      try {
        await asked((channel) => channel.confirm(signal, (proof) => { told = () => report(proof); }));
      } finally {
        told();
      }
    },
    send: (request, signal) => asked((channel) => channel.send(request, signal)),
  };
}
