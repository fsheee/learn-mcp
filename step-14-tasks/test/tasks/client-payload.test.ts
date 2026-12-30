import { describe, expect, it } from "vitest";
import { context, createFakeTenantRunner } from "../tenancy/fakes";
import { startSalesReport } from "../../src/tools/salesReports";

const seedOrg = "org_alpha";
const runner = createFakeTenantRunner({
  [seedOrg]: {
    // Order id 2345 makes the MAX(id) boundary query return "2345",
    // so estimatedYears = floor(2345 / 1000) = 2.
    orders: [{ id: 2345, org_id: seedOrg }],
  },
}).runner;
const alpha = context(seedOrg, "user_alpha", "admin");

function workflowBinding(): any {
  return {
    create: async () => {},
  };
}

describe("sales report — exact client payload test", () => {
  it("accepts a report year as a number from the client", async () => {
    const env = { SALES_REPORT_WORKFLOW: workflowBinding() } as unknown as Env;
    const result = await startSalesReport(env, alpha, { year: 2026 }, runner);
    expect(result.year).toBe(2026);
  });

  it("accepts a report year as a string from the client", async () => {
    const env = { SALES_REPORT_WORKFLOW: workflowBinding() } as unknown as Env;
    const result = await startSalesReport(env, alpha, { year: "2026" }, runner);
    expect(result.year).toBe(2026);
  });

  it("computes estimatedYears as a whole number even though the boundary id is not a whole number of thousands", async () => {
    const env = { SALES_REPORT_WORKFLOW: workflowBinding() } as unknown as Env;
    const result = await startSalesReport(env, alpha, { year: 2026 }, runner);
    expect(result.estimatedYears).toBe(2); // floor(2345 / 1000) = 2
  });
});