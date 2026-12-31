// The worker that checks a machine's report, so that the page stays quick meanwhile.
// The page asks and judges the answer: src/nsh/chat/service/report-check.ts.
import { start } from "./hardware.js";
import { hashOf } from "./hash.js";
import { reportTranscript } from "./src/transcript.js";

/** Set by build.mjs. The same in the page's part. */
declare const BUILD: string;

/** The check of the hardware. The page says first where it is. */
let ready: Promise<unknown> | undefined;
/** After a crash its memory may be wrong. What it finds then counts for nothing, not against a machine either. */
let broken = false;
addEventListener("error", () => { broken = true; });
const whole = () => { if (broken) throw new Error("The check of the hardware broke off."); };

onmessage = async ({ data: { id, question, program } }: MessageEvent<{ id?: number; question?: string; program?: string }>) => {
  if (program !== undefined) {
    ready = start(program);
    // Then this worker is of no use, and the page starts another.
    ready.catch(reportError);
    return;
  }
  // Asked for a sign of life.
  if (question === undefined) return postMessage({});
  const answer = { id, build: BUILD, digest: await hashOf(new TextEncoder().encode(question)) };
  try {
    if (!ready) throw new Error("The check of the hardware is missing.");
    await ready;
    whole();
    const { report, nonce, options } = JSON.parse(question);
    const transcript = await reportTranscript(report, nonce, options);
    whole();
    postMessage({ ...answer, transcript });
  } catch (error) {
    postMessage({ ...answer, error: error instanceof Error ? error.message : String(error) });
  }
};
