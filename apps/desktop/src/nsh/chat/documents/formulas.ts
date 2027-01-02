// The results of simple formulas of a sheet, where the file has none: sums and the like, and plain arithmetic within
// the sheet. Programs such as openpyxl save formulas without results. Anything else stays unknown, as a wrong number
// would be worse than none.

/** What a cell counts as: a number, a formula without a result, a text that sums pass over, or something that no sum can take. Absent: empty. */
export type CellValue = number | { formula: string } | "text" | "unknown";

/** So many cells are looked at for all formulas of a sheet. */
const MOST_STEPS = 200_000;
const LONGEST = 1000;
const TOKEN = /\s*(?:(\d+(?:\.\d*)?(?:E[+-]?\d+)?|\.\d+)|\$?([A-Z]{1,3})\$?(\d{1,7})(?![\w.])|([A-Z]+)(?=\()|([-+*/%(),:]))\s*/y;

/** Each over the numbers of its cells. */
const FUNCTIONS: Readonly<Record<string, (numbers: readonly number[]) => number>> = {
  SUM: (numbers) => numbers.reduce(add, 0),
  AVERAGE: (numbers) => numbers.reduce(add, 0) / numbers.length,
  MIN: (numbers) => numbers.reduce((least, next) => Math.min(least, next), numbers[0] ?? 0),
  MAX: (numbers) => numbers.reduce((most, next) => Math.max(most, next), numbers[0] ?? 0),
  COUNT: (numbers) => numbers.length,
};

/** As in a spreadsheet, what is left of 0.1 + 0.2 - 0.3 is nothing. */
function add(a: number, b: number): number {
  const sum = a + b;
  return Math.abs(sum) < Math.abs(a) * 1e-15 ? 0 : sum;
}

/** Any reason why there is no result. */
const unknown = (): never => { throw new Error("No result"); };

export const placeOf = (column: number, row: number) => `${column} ${row}`;
export const columnOf = (letters = "") => [...letters].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0);

/** Gives the result of the formula in a cell, as it would show, or nothing. `cells` by `placeOf`. */
export function resultsOf(cells: ReadonlyMap<string, CellValue>): (place: string) => string | undefined {
  const results = new Map<string, number | undefined>();
  let steps = 0;
  const numberAt = (place: string): number | "text" | undefined => {
    if (++steps > MOST_STEPS) unknown();
    const cell = cells.get(place);
    if (cell === "unknown") return unknown();
    if (typeof cell !== "object") return cell;
    if (!results.has(place)) {
      // One that leads back to itself finds this.
      results.set(place, undefined);
      results.set(place, calculate(cell.formula, numberAt));
    }
    return results.get(place) ?? unknown();
  };
  return (place) => {
    try {
      const result = numberAt(place);
      return typeof result === "number" ? String(Number(result.toPrecision(15))) : undefined;
    } catch {
      return undefined;
    }
  };
}

function calculate(formula: string, numberAt: (place: string) => number | "text" | undefined): number {
  const text = formula.length > LONGEST ? unknown() : formula.toUpperCase();
  let token: { number?: string; column?: string; row?: string; name?: string; mark?: string } | undefined;
  let at = 0;
  const next = () => {
    TOKEN.lastIndex = at;
    const found = TOKEN.exec(text);
    if (!found && at < text.length) unknown();
    const [, number, column, row, name, mark] = found ?? [];
    token = found ? { number, column, row, name, mark } : undefined;
    if (found) at = TOKEN.lastIndex;
  };
  const isNext = (mark: string) => token?.mark === mark;
  const take = (mark: string) => { if (!isNext(mark)) return false; next(); return true; };
  const cell = () => {
    const place = { column: columnOf(token!.column), row: Number(token!.row) };
    next();
    return place;
  };
  /** The numbers of `A1`, `A1:B9` or any arithmetic, as an argument. Texts in cells do not count. */
  const argument = (): number[] => {
    const [before, atStart] = [token, at];
    if (token?.column) {
      const from = cell(), to = take(":") ? token?.column ? cell() : unknown() : from;
      if (isNext(",") || isNext(")")) {
        const numbers: number[] = [];
        for (let row = Math.min(from.row, to.row); row <= Math.max(from.row, to.row); row++) {
          for (let column = Math.min(from.column, to.column); column <= Math.max(from.column, to.column); column++) {
            const value = numberAt(placeOf(column, row));
            if (typeof value === "number") numbers.push(value);
          }
        }
        return numbers;
      }
      [token, at] = [before, atStart];
    }
    return [sum()];
  };
  const factor = (): number => {
    if (take("-")) return -factor();
    if (take("+")) return factor();
    let value: number;
    if (token?.number) { value = Number(token.number); next(); }
    else if (token?.column) {
      const { column, row } = cell(), found = numberAt(placeOf(column, row)) ?? 0;
      value = found === "text" ? unknown() : found;
    } else if (token?.name) {
      const work = Object.hasOwn(FUNCTIONS, token.name) ? FUNCTIONS[token.name]! : unknown();
      next();
      take("(");
      const numbers = argument();
      while (take(",")) for (const number of argument()) numbers.push(number);
      if (!take(")")) unknown();
      value = work(numbers);
    } else {
      if (!take("(")) unknown();
      value = sum();
      if (!take(")")) unknown();
    }
    while (take("%")) value /= 100;
    return value;
  };
  const product = (): number => {
    let value = factor();
    for (;;) {
      if (take("*")) value *= factor();
      else if (take("/")) value /= factor();
      else return value;
    }
  };
  const sum = (): number => {
    let value = product();
    for (;;) {
      if (take("+")) value = add(value, product());
      else if (take("-")) value = add(value, -product());
      else return value;
    }
  };
  next();
  const value = sum();
  return token || !Number.isFinite(value) ? unknown() : value;
}
