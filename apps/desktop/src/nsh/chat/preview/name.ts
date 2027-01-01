/** Chinese, Japanese and Korean letters are twice as wide as others. */
const widthOf = (letter: string) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u.test(letter) ? 2 : 1;

/** A file name that is cut in the middle, so that its ending is seen. `room` counts narrow letters. */
export function shortName(name: string, room: number): string {
  const letters = [...name];
  if (letters.reduce((sum, letter) => sum + widthOf(letter), 0) <= room) return name;
  /** As many letters as fit. */
  const fitting = (from: readonly string[], left: number) => {
    let count = 0;
    while (count < from.length && (left -= widthOf(from[count]!)) >= 0) count++;
    return count;
  };
  const last = fitting(letters.toReversed(), Math.floor(room / 3));
  const first = fitting(letters, room - Math.floor(room / 3) - 1);
  return `${letters.slice(0, first).join("").trimEnd()}…${letters.slice(letters.length - last).join("").trimStart()}`;
}
