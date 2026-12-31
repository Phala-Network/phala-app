// The parts of the web app that load when they are first needed. An update takes the
// old ones off the server, and a page that stayed open may still ask for one.
import { ChatError } from "./engine/types";

/** Keeps what `load` gives. After a failure the next call loads again. Safari and older browsers may still give the kept failure of an `import()` until the page is reloaded (MDN: "Loading is retriable"). */
export function part<T>(load: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => loaded ??= load().catch((error: unknown) => {
    loaded = undefined;
    throw error instanceof ChatError ? error : new ChatError("unloaded", String(error));
  });
}

/** A file of the app. Throws when the server does not have it, in place of giving what the server says then. */
export async function appFile(address: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(address, init);
  if (!response.ok) throw new ChatError("unloaded", `${response.status} for ${address}`);
  return response;
}
