/**
 * The data contract between the server's tools and the widgets.
 *
 * These functions read the tool's `structuredContent` (plain JSON, so every
 * field is unknown until checked) and shape it for the screen. They are pure so
 * they can be tested without a host, a browser or a database.
 */

export type WidgetData = Record<string, unknown>;

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// --- Orders table ---

export interface Order {
  id: string;
  customerName: string;
  status: string;
  orderDate: string;
  totalAmount: number;
  itemCount: number;
}

export interface OrdersPage {
  orders: Order[];
  total: number;
  nextCursor: string | null;
}

export function readOrders(data: WidgetData): OrdersPage | null {
  if (!Array.isArray(data.orders)) return null;
  const orders = data.orders
    .map(asRecord)
    .filter((row): row is Record<string, unknown> => row !== null)
    .map((row) => ({
      id: asString(row.id),
      customerName: asString(row.customerName, "Unknown customer"),
      status: asString(row.status, "unknown"),
      orderDate: asString(row.orderDate),
      totalAmount: asNumber(row.totalAmount),
      itemCount: asNumber(row.itemCount),
    }));
  return {
    orders,
    total: asNumber(data.total, orders.length),
    nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
  };
}

// --- Sales chart ---

export interface ChartPoint {
  label: string;
  value: number;
}

export interface Chart {
  description: string;
  groupBy: string;
  valueColumn: string;
  format: "currency" | "number";
  total: number;
  points: ChartPoint[];
}

export function readChart(data: WidgetData): Chart | null {
  const value = asRecord(data.chart);
  if (!value || !Array.isArray(value.points)) return null;

  const points = value.points
    .map(asRecord)
    .filter((point): point is Record<string, unknown> => point !== null)
    .map((point) => ({
      label: asString(point.label, "—"),
      value: asNumber(point.value),
    }));

  return {
    description: asString(data.description, "Sales summary"),
    groupBy: asString(data.groupBy),
    valueColumn: asString(value.valueColumn, "value"),
    format: value.format === "currency" ? "currency" : "number",
    total: asNumber(value.total, points.reduce((sum, p) => sum + p.value, 0)),
    points,
  };
}

// --- Order form ---

export interface CreatedOrder {
  id: string;
  totalAmount: number;
  currency: string;
  itemCount: number;
}

export function readCreatedOrder(data: WidgetData): CreatedOrder | null {
  // create_order returns the new order as flat structured content;
  // show_order_form returns { mode: "create" } and creates nothing.
  if (typeof data.id !== "string" || data.totalAmount === undefined) return null;
  return {
    id: data.id,
    totalAmount: asNumber(data.totalAmount),
    currency: asString(data.currency, "USD"),
    itemCount: asNumber(data.itemCount, 1),
  };
}

// --- Task status ---

export interface TaskStatus {
  id: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  progress: number; // 0-100
  summary?: string;
  needsConfirmation?: boolean;
  estimatedYears?: number;
}

export function formatReportSummary(summary: unknown): string | undefined {
  if (typeof summary === "string" && summary.trim() !== "") return summary;
  const value = asRecord(summary);
  if (!value) return undefined;
  const hasReportFields =
    typeof value.orderCount === "number" ||
    typeof value.totalSales === "string" ||
    typeof value.monthsWithSales === "number";
  if (!hasReportFields) return undefined;
  return [
    `Orders: ${asNumber(value.orderCount)}`,
    `Total sales: ${asString(value.totalSales, "0.00")}`,
    `Months with sales: ${asNumber(value.monthsWithSales)}`,
  ].join("\n");
}

export function readTaskStatus(data: WidgetData): TaskStatus | null {
  // Try taskId (legacy) or id
  const id = typeof data.id === "string" ? data.id : typeof data.taskId === "string" ? data.taskId : null;
  if (!id || typeof data.status !== "string") return null;

  return {
    id,
    status: data.status as TaskStatus["status"],
    progress: asNumber(data.progress, 0),
    summary: formatReportSummary(data.summary),
    needsConfirmation: typeof data.needsConfirmation === "boolean" ? data.needsConfirmation : undefined,
    estimatedYears: typeof data.estimatedYears === "number" ? data.estimatedYears : undefined,
  };
}
