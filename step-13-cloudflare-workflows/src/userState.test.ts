import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import {
  DRAFT_BUSY_MESSAGE,
  DRAFT_TTL_MS,
  getUserState,
  WRITE_LIMIT,
  type AddToDraftInput,
  type Draft,
  type DraftSnapshot,
} from "./userState";
import { tenantObjectName } from "./tenantNames";

/**
 * Integration tests for the UserState Durable Object.
 *
 * They run in the Workers runtime, against the real object configured by
 * wrangler.jsonc. Every test uses a fresh company ID, because one object lives
 * per company and user: sharing an ID between tests would share their drafts
 * and write counts.
 */

function uniqueOrg(): string {
  return `org-${crypto.randomUUID()}`;
}

type StateStub = ReturnType<typeof getUserState>;

/** Adds to a draft and fails the test if the object says it is busy. */
async function add(
  stub: StateStub,
  input: AddToDraftInput,
): Promise<DraftSnapshot> {
  const result = await stub.addToDraft(input);
  if (result.status !== "ok") throw new Error(result.message);
  return result.snapshot;
}

describe("UserState naming", () => {
  it("gives the same user ID in two companies different objects", async () => {
    const userId = "shared-user";
    const orgA = uniqueOrg();
    const orgB = uniqueOrg();
    const a = getUserState(env, { orgId: orgA, userId });
    const b = getUserState(env, { orgId: orgB, userId });

    expect(tenantObjectName({ orgId: orgA, userId })).toBe(
      `org:${orgA}:user:${userId}`,
    );
    expect(tenantObjectName({ orgId: orgA, userId })).not.toBe(
      tenantObjectName({ orgId: orgB, userId }),
    );

    await add(a, {
      customerId: "1",
      items: [{ productId: "10", quantity: 1 }],
    });
    await add(b, {
      customerId: "2",
      items: [{ productId: "20", quantity: 3 }],
    });

    const [draftA, draftB] = await Promise.all([a.getDraft(), b.getDraft()]);
    expect(draftA.draft?.customerId).toBe("1");
    expect(draftA.draft?.items).toEqual([{ productId: "10", quantity: 1 }]);
    expect(draftB.draft?.customerId).toBe("2");
    expect(draftB.draft?.items).toEqual([{ productId: "20", quantity: 3 }]);
  });
});

describe("draft orders", () => {
  it("builds over several calls, merges a repeated product, and submits once", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "rep-1",
    });

    const first = await add(stub, {
      items: [{ productId: "10", quantity: 2 }],
    });
    expect(first.draft?.customerId).toBeNull();

    // Setting the customer on its own leaves the products untouched.
    const withCustomer = await add(stub, { customerId: "7" });
    expect(withCustomer.draft?.customerId).toBe("7");
    expect(withCustomer.draft?.items).toEqual([{ productId: "10", quantity: 2 }]);

    const second = await add(stub, {
      customerId: "7",
      items: [
        { productId: "10", quantity: 3 },
        { productId: "11", quantity: 1 },
      ],
    });
    expect(second.draft?.customerId).toBe("7");
    expect(second.draft?.items).toEqual([
      { productId: "10", quantity: 5 },
      { productId: "11", quantity: 1 },
    ]);
    const draftId = second.draft?.draftId;
    expect(draftId).toBeTruthy();
    expect(second.draft?.draftId).toBe(first.draft?.draftId);

    const begin = await stub.beginSubmit();
    expect(begin.status).toBe("ready");
    if (begin.status !== "ready") throw new Error("expected a ready draft");
    expect(begin.retrying).toBe(false);
    expect(begin.draft.draftId).toBe(draftId);

    // A retry while the first submit is still running keeps the same identity,
    // which is what makes the database write idempotent.
    const retry = await stub.beginSubmit();
    expect(retry.status).toBe("ready");
    if (retry.status !== "ready") throw new Error("expected a ready draft");
    expect(retry.retrying).toBe(true);
    expect(retry.draft.draftId).toBe(draftId);

    await stub.finishSubmit("700");
    const after = await stub.getDraft();
    expect(after.draft).toBeNull();
    expect(after.lastOrderId).toBe("700");

    expect(await stub.beginSubmit()).toEqual({
      status: "empty",
      lastOrderId: "700",
    });
  });

  it("keeps the draft when a submit is cancelled, and clears it on request", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "rep-2",
    });

    await add(stub, {
      customerId: "9",
      items: [{ productId: "30", quantity: 1 }],
    });
    await stub.beginSubmit();

    // A change during the database write would be lost when the submit clears
    // the draft, so the object refuses it until the submit is cancelled.
    const busy = await stub.addToDraft({
      items: [{ productId: "31", quantity: 1 }],
    });
    expect(busy).toEqual({
      status: "busy",
      message: DRAFT_BUSY_MESSAGE,
    });

    await stub.cancelSubmit();
    await add(stub, { items: [{ productId: "31", quantity: 1 }] });

    const kept = await stub.getDraft();
    expect(kept.draft?.customerId).toBe("9");
    expect(kept.draft?.items).toEqual([
      { productId: "30", quantity: 1 },
      { productId: "31", quantity: 1 },
    ]);
    expect(kept.submitting).toBe(false);

    const cleared = await stub.clearDraft();
    expect(cleared.cleared).toBe(true);
    expect(cleared.snapshot.draft).toBeNull();

    const again = await stub.clearDraft();
    expect(again.cleared).toBe(false);
  });
});

describe("per-user write limit", () => {
  it("allows exactly 20 of 25 truly simultaneous calls", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "fast-rep",
    });

    const results = await Promise.all(
      Array.from({ length: WRITE_LIMIT + 5 }, () => stub.consumeWrite()),
    );

    const allowed = results.filter((result) => result.allowed);
    const refused = results.filter((result) => !result.allowed);

    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(5);
    for (const result of refused) {
      expect(result.limit).toBe(WRITE_LIMIT);
      expect(result.remaining).toBe(0);
      expect(result.retryAfterSeconds).toBeGreaterThan(0);
      expect(result.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(Number.isFinite(Date.parse(result.resetAt))).toBe(true);
    }
  });

  it("counts each user separately, even inside one company", async () => {
    const orgId = uniqueOrg();
    const first = getUserState(env, { orgId, userId: "rep-a" });
    const second = getUserState(env, { orgId, userId: "rep-b" });

    for (let i = 0; i < WRITE_LIMIT; i++) {
      expect((await first.consumeWrite()).allowed).toBe(true);
    }
    expect((await first.consumeWrite()).allowed).toBe(false);

    const fresh = await second.consumeWrite();
    expect(fresh.allowed).toBe(true);
    expect(fresh.remaining).toBe(WRITE_LIMIT - 1);
  });

  it("does not lose a draft when the same object counts writes", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "rep-c",
    });

    await add(stub, {
      customerId: "4",
      items: [{ productId: "40", quantity: 2 }],
    });
    await stub.consumeWrite();

    const snapshot = await stub.getDraft();
    expect(snapshot.draft?.customerId).toBe("4");
  });
});

describe("the clean-up alarm", () => {
  it("clears a draft left untouched for a day", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "away-rep",
    });

    await add(stub, {
      customerId: "5",
      items: [{ productId: "50", quantity: 1 }],
    });

    // Backdate the draft as if it had not been touched for over a day. The
    // alarm set by addToDraft is still scheduled.
    await runInDurableObject(stub, async (_instance, state) => {
      const draft = await state.storage.get<Draft>("draft");
      if (!draft) throw new Error("expected a stored draft");
      await state.storage.put("draft", {
        ...draft,
        updatedAt: new Date(Date.now() - DRAFT_TTL_MS - 1_000).toISOString(),
      });
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const snapshot = await stub.getDraft();
    expect(snapshot.draft).toBeNull();
    expect(snapshot.submitting).toBe(false);
  });

  it("keeps a draft that was touched inside the window", async () => {
    const stub = getUserState(env, {
      orgId: uniqueOrg(),
      userId: "active-rep",
    });

    await add(stub, {
      customerId: "6",
      items: [{ productId: "60", quantity: 1 }],
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const snapshot = await stub.getDraft();
    expect(snapshot.draft?.customerId).toBe("6");
  });
});
