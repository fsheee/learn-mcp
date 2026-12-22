import { describe, expect, it } from "vitest";
import {
  asNumber,
  asString,
  formatReportSummary,
  readChart,
  readCreatedOrder,
  readOrders,
  readTaskStatus,
} from "./contracts";

describe("asString / asNumber", () => {
  it("keeps real values and falls back on the wrong type", () => {
    expect(asString("Acme")).toBe("Acme");
    expect(asString(undefined, "—")).toBe("—");
    expect(asNumber("42.50")).toBe(42.5);
    expect(asNumber("", 7)).toBe(7);
    expect(asNumber(Number.NaN, 3)).toBe(3);
  });
});

describe("readOrders", () => {
  it("shapes a page of orders", () => {
    const page = readOrders({
      orders: [
        {
          id: "1042",
          customerName: "Acme Corp",
          status: "pending",
          orderDate: "2026-01-05 09:30:00",
          totalAmount: "1199.60",
          itemCount: "3",
        },
      ],
      total: 1,
      nextCursor: "2026-01-05T09:30:00Z",
    });

    expect(page).toEqual({
      orders: [
        {
          id: "1042",
          customerName: "Acme Corp",
          status: "pending",
          orderDate: "2026-01-05 09:30:00",
          totalAmount: 1199.6,
          itemCount: 3,
        },
      ],
      total: 1,
      nextCursor: "2026-01-05T09:30:00Z",
    });
  });

  it("fills in missing fields and the last page", () => {
    const page = readOrders({ orders: [{ id: "7" }], total: 4 });

    expect(page?.orders[0]).toMatchObject({
      id: "7",
      customerName: "Unknown customer",
      status: "unknown",
      totalAmount: 0,
    });
    expect(page?.nextCursor).toBeNull();
  });

  it("refuses a result without an orders array", () => {
    expect(readOrders({ total: 3 })).toBeNull();
    expect(readOrders({ orders: "nope" })).toBeNull();
  });
});

describe("readChart", () => {
  it("reads the server-shaped chart payload", () => {
    const chart = readChart({
      description: "Revenue by month",
      groupBy: "month",
      chart: {
        labelColumn: "month",
        valueColumn: "revenue",
        format: "currency",
        total: 600,
        points: [
          { label: "Jan 2026", value: 100 },
          { label: "Feb 2026", value: 200 },
          { label: "Mar 2026", value: 300 },
        ],
      },
    });

    expect(chart).toEqual({
      description: "Revenue by month",
      groupBy: "month",
      valueColumn: "revenue",
      format: "currency",
      total: 600,
      points: [
        { label: "Jan 2026", value: 100 },
        { label: "Feb 2026", value: 200 },
        { label: "Mar 2026", value: 300 },
      ],
    });
  });

  it("adds up the points when the total is missing", () => {
    const chart = readChart({
      chart: {
        points: [
          { label: "A", value: "2" },
          { label: "B", value: 3 },
        ],
      },
    });

    expect(chart?.total).toBe(5);
    expect(chart?.format).toBe("number");
    expect(chart?.description).toBe("Sales summary");
  });

  it("refuses a result with no chart points", () => {
    expect(readChart({ description: "Revenue" })).toBeNull();
    expect(readChart({ chart: { points: [] } })?.points).toEqual([]);
  });
});

describe("readCreatedOrder", () => {
  it("reads a confirmed order", () => {
    expect(
      readCreatedOrder({
        id: "1042",
        customerId: "7",
        totalAmount: "249.90",
        currency: "USD",
        orderedAt: "2026-01-05T09:30:00Z",
        itemCount: 2,
      }),
    ).toEqual({ id: "1042", totalAmount: 249.9, currency: "USD", itemCount: 2 });
  });

  it("treats the empty form result and errors as no order", () => {
    // show_order_form opens the form and creates nothing.
    expect(readCreatedOrder({ mode: "create" })).toBeNull();
    expect(readCreatedOrder({})).toBeNull();
  });
});

describe("readTaskStatus report summary", () => {
  it("formats the object summary returned by tasks/get", () => {
    const status = readTaskStatus({
      taskId: "22222222-2222-4222-8222-222222222222",
      status: "completed",
      progress: 100,
      summary: { orderCount: 12, totalSales: "150.00", monthsWithSales: 3 },
    });

    expect(status).toMatchObject({
      id: "22222222-2222-4222-8222-222222222222",
      status: "completed",
      progress: 100,
      summary: "Orders: 12\nTotal sales: 150.00\nMonths with sales: 3",
    });
  });

  it("keeps a string summary and ignores a missing summary", () => {
    expect(formatReportSummary("Ready to review")).toBe("Ready to review");
    expect(formatReportSummary(null)).toBeUndefined();
    expect(formatReportSummary({})).toBeUndefined();
  });
});
