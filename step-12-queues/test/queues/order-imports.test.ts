import { describe, expect, it } from "vitest";
import {
  MAX_IMPORT_ROWS,
  chunkArray,
  chunkQueueMessages,
  getImportStatus,
  importProgressPercent,
  markImportFailed,
  processImportBatch,
  validateAndParseCsv,
  type ImportOrderRow,
} from "../../src/tools/imports";
import {
  handleImportBatch,
  importBatchMessageSchema,
  isFinalImportAttempt,
  type ImportBatchMessage,
  type ImportQueueDeps,
} from "../../src/queue";
import type { QueryExecutor } from "../../src/db/query";

/**
 * The queue consumer and the order-import code, tested without a live database.
 *
 * `createFakeImportDb` is a small in-memory Postgres stand-in keyed by company.
 * It understands only the statements these modules run, and throws on anything
 * else, so the suite notices when the SQL changes. The cross-tenant tests rely
 * on it refusing a customer or product from another company, which is what
 * row-level security does in the real database.
 */

type FakeImport = {
  id: string;
  org_id: string;
  filename?: string | null;
  created_at?: Date;
  updated_at?: Date;
  total_rows: number;
  rows_processed: number;
  rows_succeeded: number;
  rows_failed: number;
  status: "pending" | "processing" | "completed" | "failed";
  last_error: string | null;
};

type FakeOrder = {
  id: string;
  org_id: string;
  customer_id: string;
  idempotency_key: string;
  total_amount: string;
};

type FakeOrderItem = {
  org_id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price: string;
};

type FakeProduct = { unit_price: string; is_active: boolean };

interface FakeSeed {
  imports?: FakeImport[];
  /** org id -> the customer ids that belong to that company */
  customers?: Record<string, string[]>;
  /** org id -> product id -> price and active flag */
  products?: Record<string, Record<string, FakeProduct>>;
  /** "orgId:userId" -> membership role */
  members?: Record<string, string>;
}

function createFakeImportDb(seed: FakeSeed = {}) {
  const imports = new Map<string, FakeImport>(
    (seed.imports ?? []).map((row) => [row.id, { ...row }]),
  );
  const batches = new Set<string>();
  const orders: FakeOrder[] = [];
  const orderItems: FakeOrderItem[] = [];
  const members = new Map<string, string>(Object.entries(seed.members ?? {}));
  const customers = new Map<string, Set<string>>(
    Object.entries(seed.customers ?? {}).map(([orgId, ids]) => [orgId, new Set(ids)]),
  );
  const products = new Map<string, Map<string, FakeProduct>>(
    Object.entries(seed.products ?? {}).map(([orgId, byId]) => [
      orgId,
      new Map(Object.entries(byId)),
    ]),
  );

  let nextOrderId = 1;
  // A switch the failure test flips: a lost connection must look like a thrown
  // error, not a row-level validation failure.
  let failOnCustomerLookup = false;

  const executor: QueryExecutor = async (sql, params = []) => {
    const text = sql.replace(/\s+/g, " ").trim();

    if (text.startsWith("INSERT INTO public.import_batches")) {
      const [orgId, importId, batchIndex, rowsInBatch] = params as [
        string,
        string,
        number,
        number,
      ];
      const key = `${importId}:${batchIndex}`;
      if (batches.has(key)) return [];
      batches.add(key);
      return [{ batch_index: batchIndex, org_id: orgId, rows_in_batch: rowsInBatch }];
    }

    if (text.startsWith("SELECT id FROM public.customer")) {
      if (failOnCustomerLookup) throw new Error("Connection to Neon was lost");
      const [orgId, customerId] = params as [string, string];
      return customers.get(orgId)?.has(customerId) ? [{ id: customerId }] : [];
    }

    if (text.startsWith("SELECT unit_price, is_active FROM public.product")) {
      const [orgId, productId] = params as [string, string];
      const product = products.get(orgId)?.get(productId);
      return product ? [{ unit_price: product.unit_price, is_active: product.is_active }] : [];
    }

    if (text.startsWith('INSERT INTO public."order"')) {
      const [orgId, customerId, , total, , idempotencyKey] = params as [
        string,
        string,
        string,
        string,
        Date,
        string,
      ];
      if (orders.some((order) => order.org_id === orgId && order.idempotency_key === idempotencyKey)) {
        return [];
      }
      const order: FakeOrder = {
        id: String(nextOrderId++),
        org_id: orgId,
        customer_id: customerId,
        idempotency_key: idempotencyKey,
        total_amount: total,
      };
      orders.push(order);
      return [{ id: order.id }];
    }

    if (text.startsWith('SELECT id FROM public."order" WHERE org_id')) {
      const [orgId, idempotencyKey] = params as [string, string];
      const order = orders.find(
        (candidate) =>
          candidate.org_id === orgId && candidate.idempotency_key === idempotencyKey,
      );
      return order ? [{ id: order.id }] : [];
    }

    if (text.startsWith("SELECT id FROM public.order_item")) {
      const [orgId, orderId, productId] = params as [string, string, string];
      const item = orderItems.find(
        (candidate) =>
          candidate.org_id === orgId &&
          candidate.order_id === orderId &&
          candidate.product_id === productId,
      );
      return item ? [{ id: "1" }] : [];
    }

    if (text.startsWith("INSERT INTO public.order_item")) {
      const [orgId, orderId, productId, quantity, unitPrice] = params as [
        string,
        string,
        string,
        number,
        string,
      ];
      orderItems.push({ org_id: orgId, order_id: orderId, product_id: productId, quantity, unit_price: unitPrice });
      return [];
    }

    if (text.startsWith("UPDATE public.imports SET last_error")) {
      const [importId, reason, permanent] = params as [string, string, boolean];
      const record = imports.get(importId);
      if (record) {
        record.last_error = reason;
        if (permanent) record.status = "failed";
      }
      return [];
    }

    if (text.startsWith("UPDATE public.imports SET status = 'processing'")) {
      const [importId] = params as [string];
      const record = imports.get(importId);
      if (record && record.status === "pending") record.status = "processing";
      return [];
    }

    if (text.startsWith("UPDATE public.imports SET rows_processed")) {
      const [importId, processed, succeeded, failed, lastError] = params as [
        string,
        number,
        number,
        number,
        string | null,
      ];
      const record = imports.get(importId);
      if (record) {
        record.rows_processed += processed;
        record.rows_succeeded += succeeded;
        record.rows_failed += failed;
        if (lastError) record.last_error = lastError;
      }
      return [];
    }

    if (text.startsWith("UPDATE public.imports SET status = CASE WHEN rows_failed")) {
      const [importId] = params as [string];
      const record = imports.get(importId);
      if (
        record &&
        record.status !== "completed" &&
        record.status !== "failed" &&
        record.rows_processed >= record.total_rows
      ) {
        record.status = record.rows_failed > 0 ? "failed" : "completed";
        if (record.rows_failed > 0 && !record.last_error) {
          record.last_error = `${record.rows_failed} row(s) failed during the import`;
        }
      }
      return [];
    }

    throw new Error(`The fake database does not model this statement: ${text}`);
  };

  // Reads one import row the way RLS does in Neon: a row for another company
  // is invisible, so the caller cannot tell it apart from a missing row.
  const tenantExecutor = (orgId: string): QueryExecutor => async (sql, params = []) => {
    const text = sql.replace(/\s+/g, " ").trim();
    if (text.startsWith("SELECT id, filename, total_rows")) {
      const record = imports.get(String((params as string[])[0]));
      if (!record || record.org_id !== orgId) return [];
      return [
        {
          ...record,
          filename: record.filename ?? null,
          created_at: record.created_at ?? new Date(0),
          updated_at: record.updated_at ?? new Date(0),
        },
      ];
    }
    return executor(sql, params);
  };

  return {
    imports,
    batches,
    orders,
    orderItems,
    members,
    executor,
    tenantExecutor,
    failOnCustomerLookup() {
      failOnCustomerLookup = true;
    },
  };
}

function depsFor(db: ReturnType<typeof createFakeImportDb>) {
  return {
    readMembership: async (userId: string, orgId: string) =>
      db.members.has(`${orgId}:${userId}`) ? { role: db.members.get(`${orgId}:${userId}`)! } : null,
    runInTenantTransaction: async <T>(
      orgId: string,
      callback: (exec: QueryExecutor) => Promise<T>,
    ): Promise<T> => {
      // A transaction is always opened for the message's company, never for a
      // company read from a row.
      expect(orgId).toBeTruthy();
      // A failed transaction rolls back in Neon, so the batch claim it made is
      // gone and the redelivered batch can run again. The fake has to undo its
      // own writes the same way, or a retry would look like a duplicate.
      const claimedBefore = new Set(db.batches);
      try {
        return await callback(db.executor);
      } catch (error) {
        db.batches.clear();
        for (const key of claimedBefore) db.batches.add(key);
        throw error;
      }
    },
  };
}

function importRows(totalRows: number): FakeImport[] {
  return [
    {
      id: "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70",
      org_id: "org-a",
      total_rows: totalRows,
      rows_processed: 0,
      rows_succeeded: 0,
      rows_failed: 0,
      status: "pending",
      last_error: null,
    },
  ];
}

function row(index: number, overrides: Partial<ImportOrderRow> = {}): ImportOrderRow {
  return {
    customerId: "1",
    productId: "10",
    quantity: 2,
    rowIndex: index,
    ...overrides,
  };
}

function message(rows: ImportOrderRow[], batchIndex = 0, totalBatches = 1): ImportBatchMessage {
  return {
    orgId: "org-a",
    userId: "user-a",
    requestId: "request-1",
    importId: "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70",
    batchIndex,
    totalBatches,
    rows,
  };
}

describe("CSV validation", () => {
  it("reads a header in any capitalisation and keeps the row order", () => {
    const rows = validateAndParseCsv(
      "CUSTOMERID,ProductID,Quantity,orderDate\n1,10,2,2026-01-02\n2,11,1,\n",
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      customerId: "1",
      productId: "10",
      quantity: 2,
      orderDate: "2026-01-02",
      rowIndex: 1,
    });
    expect(rows[1].rowIndex).toBe(2);
    expect(rows[1].orderDate).toBeUndefined();
  });

  it("ignores a column the orders table does not use", () => {
    const rows = validateAndParseCsv(
      "customerId,productId,quantity,customer_email\n1,10,2,someone@example.com\n",
    );

    expect(rows[0]).toMatchObject({ customerId: "1", quantity: 2 });
    expect(rows[0]).not.toHaveProperty("customer_email");
  });

  it("refuses a file without the required columns", () => {
    expect(() => validateAndParseCsv("customerId,productId\n1,10\n")).toThrow(
      /header is missing quantity/i,
    );
  });

  it("names the file row that failed validation", () => {
    expect(() => validateAndParseCsv("customerId,productId,quantity\n1,10,2\nabc,11,1\n")).toThrow(
      /Row 3: customerId/,
    );
  });

  it("refuses more rows than the upload limit allows", () => {
    const header = "customerId,productId,quantity\n";
    const body = "1,10,1\n".repeat(MAX_IMPORT_ROWS + 1);

    expect(() => validateAndParseCsv(header + body)).toThrow(/limit is 5000/i);
  });
});

describe("batch helpers", () => {
  it("splits rows into batches of 50", () => {
    const batches = chunkArray(Array.from({ length: 120 }, (_, index) => index), 50);
    expect(batches.map((batch) => batch.length)).toEqual([50, 50, 20]);
  });

  it("keeps each sendBatch group under 100 messages", () => {
    const messages = Array.from({ length: 250 }, (_, index) => ({ body: { index } }));
    expect(chunkQueueMessages(messages).map((group) => group.length)).toEqual([100, 100, 50]);
  });

  it("also splits a sendBatch group by size", () => {
    const padding = "x".repeat(100_000);
    const messages = Array.from({ length: 3 }, (_, index) => ({ body: { index, padding } }));
    // Two 100 KB messages fit under 256 KB; the third starts a new call.
    expect(chunkQueueMessages(messages).map((group) => group.length)).toEqual([2, 1]);
  });

  it("never reports a running import as 100 percent", () => {
    expect(importProgressPercent("processing", 100, 100)).toBe(99);
    expect(importProgressPercent("completed", 100, 100)).toBe(100);
    expect(importProgressPercent("pending", 100, 0)).toBe(0);
  });
});

describe("the queue message", () => {
  it("requires the tenant envelope", () => {
    const { orgId: _orgId, ...withoutOrg } = message([row(1)]);
    expect(importBatchMessageSchema.safeParse(withoutOrg).success).toBe(false);
  });

  it("rejects an import id that is not a UUID", () => {
    expect(
      importBatchMessageSchema.safeParse({ ...message([row(1)]), importId: "import-1" }).success,
    ).toBe(false);
  });

  it("rejects an empty batch", () => {
    expect(importBatchMessageSchema.safeParse(message([])).success).toBe(false);
  });
});

describe("processImportBatch", () => {
  const seed = (): FakeSeed => ({
    customers: { "org-a": ["1", "2"], "org-b": ["9"] },
    products: {
      "org-a": {
        "10": { unit_price: "19.99", is_active: true },
        "11": { unit_price: "5.00", is_active: true },
        "12": { unit_price: "3.00", is_active: false },
      },
      "org-b": { "90": { unit_price: "1.00", is_active: true } },
    },
  });

  it("writes every row with the envelope's company", async () => {
    const db = createFakeImportDb(seed());

    const result = await processImportBatch(
      db.executor,
      "org-a",
      "user-a",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70",
      [row(1), row(2, { productId: "11" })],
    );

    expect(result).toEqual({ succeeded: 2, failed: 0, errors: [] });
    expect(db.orders).toHaveLength(2);
    expect(db.orders.every((order) => order.org_id === "org-a")).toBe(true);
    expect(db.orderItems.every((item) => item.org_id === "org-a")).toBe(true);
  });

  it("rejects a row that points at another company's customer", async () => {
    const db = createFakeImportDb(seed());

    const result = await processImportBatch(
      db.executor,
      "org-a",
      "user-a",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70",
      [row(1, { customerId: "9" })],
    );

    expect(result.failed).toBe(1);
    expect(result.errors[0]).toMatch(/not found in your company/);
    expect(db.orders).toHaveLength(0);
  });

  it("rejects an inactive product", async () => {
    const db = createFakeImportDb(seed());

    const result = await processImportBatch(
      db.executor,
      "org-a",
      "user-a",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70",
      [row(1, { productId: "12" })],
    );

    expect(result.failed).toBe(1);
    expect(result.errors[0]).toMatch(/not active/);
  });

  it("makes one order per row when the same batch is delivered twice", async () => {
    const db = createFakeImportDb(seed());
    const rows = [row(1), row(2, { productId: "11" })];

    await processImportBatch(db.executor, "org-a", "user-a", "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70", rows);
    await processImportBatch(db.executor, "org-a", "user-a", "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70", rows);

    expect(db.orders).toHaveLength(2);
    expect(db.orderItems).toHaveLength(2);
  });

  it("keeps row keys distinct across batches", async () => {
    const db = createFakeImportDb(seed());

    await processImportBatch(db.executor, "org-a", "user-a", "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70", [row(1), row(2)]);
    await processImportBatch(db.executor, "org-a", "user-a", "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70", [row(3), row(4)]);

    expect(db.orders.map((order) => order.idempotency_key)).toEqual([
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70:1",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70:2",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70:3",
      "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70:4",
    ]);
  });
});

describe("handleImportBatch", () => {
  const seed = (): FakeSeed => ({
    imports: importRows(2),
    customers: { "org-a": ["1", "2"], "org-b": ["9"] },
    products: {
      "org-a": {
        "10": { unit_price: "19.99", is_active: true },
        "11": { unit_price: "5.00", is_active: true },
      },
    },
    members: { "org-a:user-a": "member" },
  });

  it("processes the batch and completes the import", async () => {
    const db = createFakeImportDb(seed());

    const outcome = await handleImportBatch(message([row(1), row(2, { productId: "11" })]), depsFor(db));

    expect(outcome).toBe("processed");
    const record = db.imports.get("3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70")!;
    expect(record.status).toBe("completed");
    expect(record.rows_processed).toBe(2);
    expect(record.rows_succeeded).toBe(2);
    expect(db.orders).toHaveLength(2);
  });

  it("marks the import failed when a row cannot be imported", async () => {
    const db = createFakeImportDb(seed());

    await handleImportBatch(message([row(1, { customerId: "9" }), row(2)]), depsFor(db));

    const record = db.imports.get("3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70")!;
    expect(record.status).toBe("failed");
    expect(record.rows_failed).toBe(1);
    expect(record.last_error).toMatch(/Row 1: Customer 9 not found/);
  });

  it("acknowledges a redelivered batch without counting it twice", async () => {
    const db = createFakeImportDb(seed());
    const batch = message([row(1), row(2)]);

    const first = await handleImportBatch(batch, depsFor(db));
    const second = await handleImportBatch(batch, depsFor(db));

    expect(first).toBe("processed");
    expect(second).toBe("duplicate");
    const record = db.imports.get("3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70")!;
    expect(record.rows_processed).toBe(2);
    expect(db.orders).toHaveLength(2);
  });

  it("stops with a clear reason when the user has left the company", async () => {
    const db = createFakeImportDb({ ...seed(), members: {} });

    const outcome = await handleImportBatch(message([row(1), row(2)]), depsFor(db));

    expect(outcome).toBe("membership-revoked");
    const record = db.imports.get("3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70")!;
    expect(record.status).toBe("failed");
    expect(record.last_error).toMatch(/no longer a member/);
    expect(db.orders).toHaveLength(0);
  });

  it("discards a malformed message without touching the database", async () => {
    const db = createFakeImportDb(seed());
    let membershipRead = false;
    let transactionOpened = false;
    const deps: ImportQueueDeps = {
      readMembership: async () => {
        membershipRead = true;
        return { role: "member" };
      },
      runInTenantTransaction: async () => {
        transactionOpened = true;
        throw new Error("A malformed message must not open a transaction");
      },
    };

    const outcome = await handleImportBatch({ importId: "not-a-uuid" }, deps);

    expect(outcome).toBe("invalid-message");
    expect(membershipRead).toBe(false);
    expect(transactionOpened).toBe(false);
    expect(db.orders).toHaveLength(0);
  });

  it("throws an infrastructure error so the queue retries the batch", async () => {
    const db = createFakeImportDb(seed());
    db.failOnCustomerLookup();

    await expect(handleImportBatch(message([row(1)]), depsFor(db))).rejects.toThrow(
      /Connection to Neon was lost/,
    );

    const record = db.imports.get("3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70")!;
    expect(record.status).not.toBe("completed");
  });
});

describe("the last delivery before the dead-letter queue", () => {
  it("counts the first delivery plus max_retries: 3", () => {
    expect(isFinalImportAttempt(undefined)).toBe(false);
    expect(isFinalImportAttempt(1)).toBe(false);
    expect(isFinalImportAttempt(3)).toBe(false);
    expect(isFinalImportAttempt(4)).toBe(true);
    expect(isFinalImportAttempt(5)).toBe(true);
  });

  it("marks the import failed on the last delivery, so it stops saying processing", async () => {
    const db = createFakeImportDb({ imports: importRows(50) });
    const importId = importRows(1)[0].id;

    await markImportFailed(db.executor, importId, "The batch could not be processed.", true);

    const record = db.imports.get(importId)!;
    expect(record.status).toBe("failed");
    expect(record.last_error).toBe("The batch could not be processed.");
  });

  it("only records the reason on an earlier delivery, so the retry can still finish", async () => {
    const db = createFakeImportDb({ imports: importRows(50) });
    const importId = importRows(1)[0].id;

    await markImportFailed(db.executor, importId, "Connection to Neon was lost", false);

    const record = db.imports.get(importId)!;
    expect(record.status).toBe("pending");
    expect(record.last_error).toBe("Connection to Neon was lost");
  });
});

describe("get_import_status isolation", () => {
  const otherCompanyImport = (): FakeImport[] =>
    importRows(2).map((record) => ({ ...record, org_id: "org-b" }));
  it("returns nothing for an import that belongs to another company", async () => {
    const seeded = otherCompanyImport();
    const db = createFakeImportDb({ imports: seeded });

    const status = await getImportStatus(db.tenantExecutor("org-a"), seeded[0].id);

    expect(status).toBeNull();
  });

  it("returns the row for the company that owns it", async () => {
    const seeded = otherCompanyImport();
    const db = createFakeImportDb({ imports: seeded });

    const status = await getImportStatus(db.tenantExecutor("org-b"), seeded[0].id);

    expect(status).toMatchObject({
      id: seeded[0].id,
      totalRows: 2,
      status: "pending",
      progressPercent: 0,
    });
  });

  it("returns nothing for an import id that does not exist", async () => {
    const db = createFakeImportDb({ imports: importRows(2) });

    const status = await getImportStatus(
      db.tenantExecutor("org-b"),
      "00000000-0000-4000-8000-000000000000",
    );

    expect(status).toBeNull();
  });
});

describe("two companies importing at the same time", () => {
  const IMPORT_A = "3f2c1a9e-6b7d-4c8a-9e1f-2b3c4d5e6f70";
  const IMPORT_B = "7a1d2b3c-4e5f-4a6b-8c9d-0e1f2a3b4c5d";

  function seedBothCompanies() {
    return createFakeImportDb({
      imports: [
        { ...importRows(2)[0], id: IMPORT_A, org_id: "org-a" },
        { ...importRows(1)[0], id: IMPORT_B, org_id: "org-b" },
      ],
      customers: { "org-a": ["1", "2"], "org-b": ["9"] },
      products: {
        "org-a": { "10": { unit_price: "19.99", is_active: true } },
        "org-b": { "90": { unit_price: "5.00", is_active: true } },
      },
      members: { "org-a:user-a": "member", "org-b:user-b": "member" },
    });
  }

  it("puts each company's rows in that company's orders, never the other's", async () => {
    const db = seedBothCompanies();

    await handleImportBatch(message([row(1), row(2)]), depsFor(db));
    await handleImportBatch(
      {
        ...message([row(1, { customerId: "9", productId: "90" })]),
        orgId: "org-b",
        userId: "user-b",
        importId: IMPORT_B,
      },
      depsFor(db),
    );

    expect(db.orders.map((order) => order.org_id)).toEqual(["org-a", "org-a", "org-b"]);
    expect(db.orders.filter((order) => order.org_id === "org-b")).toHaveLength(1);
    expect(db.orders.every((order) => order.customer_id !== "9" || order.org_id === "org-b")).toBe(
      true,
    );
  });

  it("shows each company only its own import record", async () => {
    const db = seedBothCompanies();

    await handleImportBatch(message([row(1), row(2)]), depsFor(db));
    await handleImportBatch(
      {
        ...message([row(1, { customerId: "9", productId: "90" })]),
        orgId: "org-b",
        userId: "user-b",
        importId: IMPORT_B,
      },
      depsFor(db),
    );

    const forCompanyA = await getImportStatus(db.tenantExecutor("org-a"), IMPORT_A);
    const forCompanyB = await getImportStatus(db.tenantExecutor("org-b"), IMPORT_B);
    const aLookingAtB = await getImportStatus(db.tenantExecutor("org-a"), IMPORT_B);

    expect(forCompanyA).toMatchObject({ id: IMPORT_A, status: "completed", rowsSucceeded: 2 });
    expect(forCompanyB).toMatchObject({ id: IMPORT_B, status: "completed", rowsSucceeded: 1 });
    expect(aLookingAtB).toBeNull();
  });

  it("refuses a row that names the other company's customer", async () => {
    const db = createFakeImportDb({
      imports: [{ ...importRows(1)[0], id: IMPORT_A, org_id: "org-a" }],
      customers: { "org-a": ["1", "2"], "org-b": ["9"] },
      products: { "org-a": { "10": { unit_price: "19.99", is_active: true } } },
      members: { "org-a:user-a": "member" },
    });

    await handleImportBatch(
      { ...message([row(1, { customerId: "9", productId: "90" })]), importId: IMPORT_A },
      depsFor(db),
    );

    const record = db.imports.get(IMPORT_A)!;
    expect(record.status).toBe("failed");
    expect(record.last_error).toMatch(/Customer 9 not found in your company/);
    expect(db.orders.filter((order) => order.org_id === "org-a")).toHaveLength(0);
  });
});

describe("retries before the dead-letter queue", () => {
  it("retries each delivery, then marks the import failed on the last one", async () => {
    const db = createFakeImportDb({
      imports: importRows(1),
      customers: { "org-a": ["1"] },
      products: { "org-a": { "10": { unit_price: "19.99", is_active: true } } },
      members: { "org-a:user-a": "member" },
    });
    const importId = importRows(1)[0].id;
    db.failOnCustomerLookup();

    for (let attempt = 1; attempt <= 4; attempt++) {
      // Every delivery throws, which is what tells Cloudflare Queues to retry.
      await expect(handleImportBatch(message([row(1)]), depsFor(db))).rejects.toThrow(
        /Connection to Neon was lost/,
      );

      // The Worker records the reason after the transaction rolled back, and
      // only the last delivery may change the status.
      await markImportFailed(
        db.executor,
        importId,
        "Connection to Neon was lost",
        isFinalImportAttempt(attempt),
      );

      if (attempt < 4) {
        expect(db.imports.get(importId)!.status).not.toBe("failed");
      }
    }

    const record = db.imports.get(importId)!;
    expect(record.status).toBe("failed");
    expect(record.last_error).toBe("Connection to Neon was lost");
    expect(db.orders).toHaveLength(0);
  });
});

