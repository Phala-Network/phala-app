// The sealed channel of the phone apps with the shape the shared UI expects of
// a channel (`SealedChannel` in src/nsh/chat/transports/ohttp.ts). The work is
// in Rust; the sign-in is added there, so it never passes through here.
import { PhoneChannel, type PhoneRequest } from "phone-host";

/** Like the web client's error of this name, which the shared UI reads by its code. */
class OhttpError extends Error {
  override readonly name = "OhttpError";
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(message);
  }
}

/** `releases` are the service's accepted releases, each a `measurements.json`. */
export function phoneChannel(gateway: string, releases: string[]) {
  const { origin } = new URL(gateway);
  const channel = new PhoneChannel(origin, releases);

  return {
    /** Proves the service's hardware and release; throws when it cannot. */
    confirm: () => channel.confirm().catch((error: unknown) => { throw channelError(error); }),

    async fetch(input: string, init: RequestInit = {}): Promise<Response> {
      const url = new URL(input);
      if (url.origin !== origin) throw new OhttpError("unsupported-request", `${url.origin} is not the chat service.`);
      const { signal } = init;
      signal?.throwIfAborted();
      const request = channel.request(
        init.method ?? "GET", url.pathname + url.search,
        Object.fromEntries(new Headers(init.headers)), bytes(init.body),
      );
      const stop = () => request.cancel();
      const settle = () => signal?.removeEventListener("abort", stop);
      const failed = (error: unknown) => {
        settle();
        return signal?.aborted ? signal.reason : channelError(error);
      };
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const { status, headers } = await request.respond();
        const empty = status === 204 || status === 304;
        if (empty) settle();
        return new Response(empty ? null : body(request, settle, failed), { status, headers });
      } catch (error) {
        throw failed(error);
      }
    },
  };
}

function body(request: PhoneRequest, settle: () => void, failed: (error: unknown) => unknown) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const piece = await request.read();
        if (piece) return controller.enqueue(piece);
        settle();
        controller.close();
      } catch (error) {
        controller.error(failed(error));
      }
    },
    cancel() {
      settle();
      request.cancel();
    },
  });
}

function bytes(body: RequestInit["body"]): Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  throw new OhttpError("unsupported-request", "Only text and bytes can be sent.");
}

/** Network and key storage errors pass through, as they do from `fetch`. */
function channelError(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return error;
  switch (error.code) {
    case "network":
    case "locked":
    case "unavailable":
      return error;
    case "signed-out":
      return new OhttpError("refused", error.message, 401);
    default:
      return new OhttpError(error.code, error.message, "status" in error ? Number(error.status) : undefined);
  }
}
