// The worker of code-colors-web.ts, which says what it is for. It answers each
// message with `Answer`: the first, with the addresses of what it loads, and then
// each piece of code. While it works on one it says `null` now and then.
import type { Answer } from "../src/nsh/chat/code-colors-web";
import start, { Colors } from "../.nsh/colors/chat_colors.js";

const thread = self as unknown as { onmessage: (event: MessageEvent) => void; postMessage: (message: Answer | null) => void };
/** Between two signs of progress, in milliseconds. */
const PAUSE = 250;
let colors: Colors;

function find(language: string, code: string): Uint32Array {
  const pieces: number[] = [];
  let said = performance.now();
  colors.begin(language);
  for (const line of code.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    for (const number of colors.line(line)) pieces.push(number);
    if (performance.now() - said < PAUSE) continue;
    thread.postMessage(null);
    said = performance.now();
  }
  return Uint32Array.from(pieces);
}

thread.onmessage = async ({ data }) => {
  const from = performance.now();
  let value: Answer["value"];
  try {
    if (data.program) {
      const [, file] = await Promise.all([start({ module_or_path: data.program }), fetch(data.rules).then((response) => response.arrayBuffer())]);
      colors = new Colors(new Uint8Array(file));
      value = new Uint32Array();
    } else {
      value = find(data.language, data.code);
    }
  } catch {
    // It may have stopped in the middle of its work. The page starts another.
  }
  thread.postMessage({ value, time: performance.now() - from });
};
