import { describe, expect, it } from "vitest";
import { buildSalesChart } from "./chart";

describe("buildSalesChart", () => {
  it("reads month revenue and shows oldest first", () => {
    // monthly_revenue orders newest first.
    const chart = buildSalesChart(
      ["month", "revenue"],
      [
        { month: "2026-03-01", revenue: "300.00" },
        { month: "2026-02-01", revenue: "200.00" },
        { month: "2026-01-01", revenue: "100.00" },
      ],
      "month",
    );

    expect(chart.labelColumn).toBe("month");
    expect(chart.valueColumn).toBe("revenue");
    expect(chart.format).toBe("currency");
    expect(chart.points).toEqual([
      { label: "Jan 2026", value: 100 },
      { label: "Feb 2026", value: 200 },
      { label: "Mar 2026", value: 300 },
    ]);
    expect(chart.total).toBe(600);
  });

  it("uses the product name and revenue columns", () => {
    const chart = buildSalesChart(
      ["product_id", "sku", "product_name", "category", "units_sold", "revenue"],
      [
        {
          product_id: "12",
          sku: "TOOL-001",
          product_name: "Cordless Drill",
          category: "Tools",
          units_sold: 40,
          revenue: "1199.60",
        },
      ],
      "product",
    );

    expect(chart.labelColumn).toBe("product_name");
    expect(chart.valueColumn).toBe("revenue");
    expect(chart.points).toEqual([{ label: "Cordless Drill", value: 1199.6 }]);
  });

  it("uses total_revenue for customer groupings", () => {
    const chart = buildSalesChart(
      ["customer_id", "customer_name", "tier", "total_revenue", "order_count"],
      [
        {
          customer_id: "7",
          customer_name: "Acme Corp",
          tier: "premium",
          total_revenue: "5000.00",
          order_count: 4,
        },
      ],
      "customer",
    );

    expect(chart.labelColumn).toBe("customer_name");
    expect(chart.valueColumn).toBe("total_revenue");
    expect(chart.format).toBe("currency");
    expect(chart.points[0]).toEqual({ label: "Acme Corp", value: 5000 });
  });

  it("counts units as plain numbers, not money", () => {
    const chart = buildSalesChart(
      ["product_name", "units_sold"],
      [
        { product_name: "A", units_sold: 5 },
        { product_name: "B", units_sold: 2 },
      ],
      "product",
    );

    expect(chart.valueColumn).toBe("units_sold");
    expect(chart.format).toBe("number");
    expect(chart.total).toBe(7);
  });

  it("returns an empty chart for no rows", () => {
    const chart = buildSalesChart(["month", "revenue"], [], "month");
    expect(chart.points).toEqual([]);
    expect(chart.total).toBe(0);
  });
});
