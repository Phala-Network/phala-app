// The made-up files that the sample computer gives.
import { line, pdfOf } from "../documents/pdf-fixture";
import { writeZip } from "../documents/zip-write";
import { utf8 } from "../service/bytes";

const MONTHS = [["January", 41, 1200], ["February", 33, 950.5], ["March", 48, 1410.25], ["April", 45, 1322], ["May", 52, 1580.75], ["June", 39, 1104.4]] as const;

const csv = `month,orders,amount,note\n${MONTHS.map(([month, orders, amount]) => `${month},${orders},${amount.toFixed(2)},${month === "February" ? '"Short month, one holiday"' : ""}`).join("\n")}\n`;

const script = `"""Makes the report from a table of sales."""
import csv
from pathlib import Path

SOURCE = Path("uploads/sales-2026.csv")


def months(path: Path) -> list[tuple[str, int, float]]:
    with path.open(newline="") as file:
        return [(row["month"], int(row["orders"]), float(row["amount"])) for row in csv.DictReader(file)]


def main() -> None:
    rows = months(SOURCE)
    total = sum(amount for _, _, amount in rows)
    # The best month comes first in the text.
    best = max(rows, key=lambda row: row[2])
    print(f"Total {total:.2f}, best month {best[0]}")


if __name__ == "__main__":
    main()
`;

const chart = MONTHS.map(([month, , amount], index) => `0.56 0.72 0.31 rg ${72 + index * 76} 420 48 ${Math.round(amount / 8)} re f\n0.1 g ${line(72 + index * 76, 404, 9, month)}`).join("");
const table = MONTHS.map(([month, orders, amount], index) => `${index % 2 ? "" : `0.95 g 72 ${664 - index * 24} 451 24 re f\n`}0.1 g ${line(80, 672 - index * 24, 11, month)}${line(280, 672 - index * 24, 11, String(orders))}${line(440, 672 - index * 24, 11, amount.toFixed(2))}`).join("");

const report = () => pdfOf({ pages: [
  `0.1 g ${line(72, 750, 26, "Sales, January to June", 2)}${line(72, 724, 11, "A made-up report. Every number in it is an example.")}0.56 0.72 0.31 RG 2 w 72 708 m 523 708 l S\n0.1 g ${line(72, 672, 11, "Sales were highest in May, with 52 orders. February was the lowest month.")}${line(72, 654, 11, "The next page has the numbers of each month.")}${chart}`,
  `0.1 g ${line(72, 750, 18, "The numbers", 2)}0.1 g 72 690 451 24 re f\n1 g ${line(80, 698, 11, "Month", 2)}${line(280, 698, 11, "Orders", 2)}${line(440, 698, 11, "Amount", 2)}${table}`,
] });

/** As openpyxl writes it: the sum has no result. */
export const salesWorkbook = (march: number) => writeZip({
  "xl/workbook.xml": '<workbook><sheets><sheet name="Sales" r:id="a"/></sheets></workbook>',
  "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="a" Type="x/worksheet" Target="worksheets/1.xml"/></Relationships>',
  "xl/worksheets/1.xml": `<worksheet><sheetData>${[["Month", "Sales"], ["January", 12], ["February", 22], ["March", march], ["Total", "=SUM(B2:B4)"]]
    .map((row, at) => `<row r="${at + 1}">${row.map((cell, column) => `<c r="${"AB"[column]}${at + 1}"${typeof cell === "number" ? `><v>${cell}</v>` : cell.startsWith("=") ? `><f>${cell.slice(1)}</f><v></v>` : ` t="inlineStr"><is><t>${cell}</t></is>`}</c>`).join("")}</row>`).join("")}</sheetData></worksheet>`,
});

export const demoFiles: Readonly<Record<string, () => Uint8Array<ArrayBuffer>>> = {
  "sales-report-january-to-june-2026.pdf": report,
  "make_report.py": () => utf8(script),
  "sales.csv": () => utf8(csv),
};
