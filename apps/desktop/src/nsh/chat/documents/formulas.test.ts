import { expect, test } from "nsh/test";
import { type CellValue, placeOf, resultsOf } from "./formulas";

/** The results of A1, A2 … of a column. */
const results = (...cells: (CellValue | string | undefined)[]) => {
  const places = new Map(cells.flatMap((cell, index): [string, CellValue][] => cell === undefined ? [] : [[placeOf(1, index + 1), typeof cell === "string" && cell.startsWith("=") ? { formula: cell.slice(1) } : cell as CellValue]]));
  const result = resultsOf(places);
  return cells.map((_, index) => result(placeOf(1, index + 1)));
};
const of = (formula: string, ...cells: (CellValue | string | undefined)[]) => results(...cells, formula).at(-1);

test("sums and plain arithmetic have the results of a spreadsheet", () => {
  expect(of("=SUM(A1:A3)", 12, 22, 19)).toBe("53");
  expect(of("=sum($A$1:A$2, A3*2, 1)", 12, 22, 19)).toBe("73");
  expect([of("=AVERAGE(A1:A3)", 1, undefined, 3), of("=MIN(A1:A2)", 4, -2), of("=MAX(A1:A2)", 4, -2), of("=COUNT(A1:A3)", 4, "text", 1)]).toEqual(["2", "-2", "4", "2"]);
  expect([of("=1+2*3-4/2"), of("=-(1+2)*10%"), of("=2--3"), of("=1.5E3/A9")]).toEqual(["5", "-0.3", "5", undefined]);
  // What rounding leaves is not shown.
  expect([of("=0.1+0.2"), of("=0.1+0.2-0.3"), of("=SUM(A1:A3)", 0.1, 0.2, -0.3)]).toEqual(["0.3", "0", "0"]);
  // Through other formulas, in any order. An empty cell counts as nothing, and a text in a sum does not count.
  expect(results("=A2*2", "=A3+1", 4, "=SUM(A1:A3)", "=A9+1")).toEqual(["10", "5", "4", "19", "1"]);
  expect(of("=SUM(A1:A2)", "text", 5)).toBe("5");
});

test("what is not that simple has no result", () => {
  for (const formula of ["=Other!A1", "='My sheet'!A1+1", "=A1&A2", "=IF(A1>1,2,3)", "=SUM(A:A)", "=SUM(A1:A2", "=A1 A2", "=LOG10(A1)", "=A1:A2", "=2^3", "=", "=1/0", "=AVERAGE(A3:A4)", "=toString(1)", `=${"(".repeat(2000)}1`, `=${"(".repeat(990)}1`]) expect([formula, of(formula, 1, 2)]).toEqual([formula, undefined]);
  // A text or an unknown value is not taken for a number, and a circle ends.
  expect([of("=A1+1", "text"), of("=SUM(A1:A2)", 1, "unknown"), of("=SUM(A1:A2)", 1, "=NOW()")]).toEqual([undefined, undefined, undefined]);
  expect(results("=A2", "=A1", "=SUM(A1:A3)")).toEqual([undefined, undefined, undefined]);
});

test("many formulas over many cells end soon", () => {
  const started = Date.now();
  results(...Array.from({ length: 5000 }, () => "=SUM(B1:ZZ9999999)"), ...Array.from({ length: 5000 }, (_, index) => `=A${index + 5002}+1`), 1);
  expect(Date.now() - started).toBeLessThan(1000);
});
