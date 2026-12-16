/**
 * Shapes a sales summary for the chart widget.
 *
 * The tool's rows are generic query output: column names differ by grouping
 * (revenue, total_revenue, units_sold …). The widget should not have to guess.
 * This picks the label and value columns once on the server and returns a small
 * payload sized for the screen, while the text answer beside it keeps the full
 * data fallback.
 */

export type ChartPoint = { label: string; value: number };

export type SalesChartData = {
  labelColumn: string;
  valueColumn: string;
  format: "currency" | "number";
  total: number;
  points: ChartPoint[];
};

const labelPreference = [
  "month",
  "product_name",
  "customer_name",
  "status",
  "category",
  "sku",
];

const valuePreference = [
  "revenue",
  "total_revenue",
  "units_sold",
  "order_count",
];

const monthNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function toNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatLabel(value: unknown): string {
  if (value === null || value === undefined) return "—";
  const text = String(value);
  const month = /^(\d{4})-(\d{2})/.exec(text);
  if (!month) return text;
  const name = monthNames[Number(month[2]) - 1];
  return name ? `${name} ${month[1]}` : text;
}

/** True when at least one row holds a number in this column. */
function hasNumbers(
  rows: Array<Record<string, unknown>>,
  column: string,
): boolean {
  return rows.some((row) => toNumber(row[column]) !== null);
}

function pickColumn(
  candidates: string[],
  columns: string[],
  rows: Array<Record<string, unknown>>,
  needsNumbers: boolean,
): string | undefined {
  const inColumns = candidates.filter((column) => columns.includes(column));
  const fallback = columns.filter((column) => !inColumns.includes(column));
  for (const column of [...inColumns, ...fallback]) {
    const numeric = hasNumbers(rows, column);
    if (numeric === needsNumbers) return column;
  }
  return undefined;
}

export function buildSalesChart(
  columns: string[],
  rows: Array<Record<string, unknown>>,
  groupBy: string,
): SalesChartData {
  const valueColumn =
    pickColumn(valuePreference, columns, rows, true) ??
    columns.find((column) => hasNumbers(rows, column)) ??
    "";
  const labelColumn =
    pickColumn(
      labelPreference.filter((column) => column !== valueColumn),
      columns.filter((column) => column !== valueColumn),
      rows,
      false,
    ) ??
    columns.find((column) => column !== valueColumn) ??
    columns[0] ??
    "";

  const points = rows
    .map((row) => {
      const value = toNumber(row[valueColumn]);
      if (value === null) return null;
      return { label: formatLabel(row[labelColumn]), value };
    })
    .filter((point): point is ChartPoint => point !== null);

  // Month buckets arrive newest first; a chart reads oldest to newest.
  if (labelColumn === "month" || groupBy === "month") {
    points.reverse();
  }

  const format =
    valueColumn === "revenue" || valueColumn === "total_revenue"
      ? "currency"
      : "number";

  return {
    labelColumn,
    valueColumn,
    format,
    total: points.reduce((sum, point) => sum + point.value, 0),
    points,
  };
}
