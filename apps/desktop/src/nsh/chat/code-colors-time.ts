// The time that a page spends on the colors of code, in seconds.

/** For all code of the page together. While it is used up, code stays plain. */
export const BUSY_LIMIT = 60;
/** Given back in a minute, for a page that stays open all day. */
const REFILL = 2;

/** The seconds of work done, of which some are given back with the time. */
export function createBusy(now = performance.now()) {
  let busy = 0;
  return {
    at(time = performance.now()) {
      busy = Math.max(0, busy - (time - now) / 60_000 * REFILL);
      now = time;
      return busy;
    },
    add(seconds: number) { busy += seconds; },
  };
}
