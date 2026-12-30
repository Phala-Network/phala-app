/**
 * The `data` payloads of a Server-Sent Events body, as the WHATWG event stream
 * format defines them, and `undefined` for each comment: the service writes one
 * to say that it is still there. Event names and ids are skipped.
 */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let data: string[] = [];
  let ended = false;
  try {
    while (!ended) {
      const { done, value } = await reader.read();
      buffered += done ? decoder.decode() : decoder.decode(value, { stream: true });
      ended = done;
      let from = 0;
      for (;;) {
        const end = buffered.slice(from).search(/[\r\n]/);
        if (end < 0) break;
        const at = from + end;
        // A CR at the very end may be half of a CRLF still in transit.
        if (buffered[at] === "\r" && at + 1 === buffered.length && !ended) break;
        const line = buffered.slice(from, at);
        from = at + (buffered[at] === "\r" && buffered[at + 1] === "\n" ? 2 : 1);
        if (line === "") {
          if (data.length) yield data.join("\n");
          data = [];
        } else if (line[0] === ":") {
          yield undefined;
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
      }
      buffered = buffered.slice(from);
    }
  } finally {
    // A consumer that stops early closes the connection too.
    await reader.cancel().catch(() => undefined);
  }
}
