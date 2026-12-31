// The check of a machine's hardware proof, which the installed apps have, too
// (hardware-check), and the requests for the vendor's certificates that it needs.
import * as program from "hardware-check";

/** Set by build.mjs for tests alone: stand-in hardware, in place of the vendor's. */
declare const TEST_HARDWARE: { root: string; pccs: string } | undefined;

/** For all certificates of one check. */
const TIME_LIMIT = 30_000;

const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));

/** Loads it. It has to be there before anything is checked. */
export const start = (address: string) => program.default({ module_or_path: address });

/** A crash breaks this worker (report-thread.ts). The page hears of it and starts another. */
function lost(error: unknown): never {
  if (error instanceof WebAssembly.RuntimeError) reportError(error);
  throw error;
}

/** The vendor's certificates for a quote. `asking` is called before each request. */
export async function getCollateral(quote: Uint8Array, pccs: string | undefined, asking: () => void): Promise<{ tcb_info: string; qe_identity: string }> {
  const signal = AbortSignal.timeout(TIME_LIMIT);
  const get = async (url: string) => {
    asking();
    const answer = await fetch(url, { signal });
    return { status: answer.status, headers: [...answer.headers], body: new Uint8Array(await answer.arrayBuffer()) };
  };
  return program.collateral(pccs || TEST_HARDWARE?.pccs, quote, get).catch(lost);
}

/** Throws unless the quote holds at `now`, in seconds, up to the vendor's root. */
export function verify(quote: Uint8Array, collateral: object, now: number): { status: string; td?: { reportData: Uint8Array } } {
  try {
    const time = BigInt(now);
    const { status, report } = TEST_HARDWARE
      ? program.verifyTo(Uint8Array.from(atob(TEST_HARDWARE.root), (char) => char.charCodeAt(0)), quote, collateral, time)
      : program.verify(quote, collateral, time);
    const td = report.TD10 ?? report.TD15?.base ?? report.TD15Ex?.base.base;
    return { status, ...(td && { td: { reportData: bytesOf(td.report_data) } }) };
  } catch (error) {
    return lost(error);
  }
}
