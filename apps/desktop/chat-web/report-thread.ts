// The worker that checks a machine's report, so that the page stays quick meanwhile.
// The page asks and judges the answer: src/nsh/chat/service/report-check.ts.
import { hashOf } from "./hash.js";
import { reportTranscript } from "./src/transcript.js";

/** Set by build.mjs. The same in the page's part. */
declare const BUILD: string;

onmessage = async ({ data: { id, question } }: MessageEvent<{ id?: number; question?: string }>) => {
  // Asked for a sign of life.
  if (question === undefined) return postMessage({});
  const answer = { id, build: BUILD, digest: await hashOf(new TextEncoder().encode(question)) };
  try {
    const { report, nonce, options } = JSON.parse(question);
    postMessage({ ...answer, transcript: await reportTranscript(report, nonce, options) });
  } catch (error) {
    postMessage({ ...answer, error: error instanceof Error ? error.message : String(error) });
  }
};
