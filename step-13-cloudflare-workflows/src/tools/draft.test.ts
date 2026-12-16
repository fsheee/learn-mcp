import { describe, expect, it } from "vitest";
import {
  addToDraftSchema,
  describeDraft,
  DraftValidationError,
  draftToOrderInput,
  rateLimitMessage,
} from "./draft";
import type { Draft } from "../userState";

const draft: Draft = {
  draftId: "draft-1",
  customerId: "31",
  items: [
    { productId: "88", quantity: 2 },
    { productId: "89", quantity: 1 },
  ],
  updatedAt: "2026-12-11T10:00:00.000Z",
};

describe("addToDraftSchema", () => {
  it("accepts a customer on its own, so a rep can set it after the products", () => {
    expect(addToDraftSchema.safeParse({ customerId: "31" }).success).toBe(true);
  });

  it("accepts items without a customer", () => {
    expect(
      addToDraftSchema.safeParse({
        items: [{ productId: "88", quantity: 2 }],
      }).success,
    ).toBe(true);
  });

  it("rejects a call that would change nothing", () => {
    const result = addToDraftSchema.safeParse({});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain("Provide items");
    }
  });

  it("rejects an empty item list and a non-numeric product ID", () => {
    expect(addToDraftSchema.safeParse({ items: [] }).success).toBe(false);
    expect(
      addToDraftSchema.safeParse({ items: [{ productId: "abc", quantity: 1 }] })
        .success,
    ).toBe(false);
  });
});

describe("draftToOrderInput", () => {
  it("turns a complete draft into create_order's own input", () => {
    expect(draftToOrderInput(draft)).toEqual({
      customerId: "31",
      items: [
        { productId: "88", quantity: 2 },
        { productId: "89", quantity: 1 },
      ],
    });
  });

  it("explains how to fix a draft with no products", () => {
    expect(() => draftToOrderInput({ ...draft, items: [] })).toThrow(
      DraftValidationError,
    );
    try {
      draftToOrderInput({ ...draft, items: [] });
    } catch (error) {
      expect((error as DraftValidationError).code).toBe("draft_invalid");
      expect((error as Error).message).toContain("no products yet");
    }
  });

  it("explains how to fix a draft with no customer", () => {
    expect(() => draftToOrderInput({ ...draft, customerId: null })).toThrow(
      DraftValidationError,
    );
    try {
      draftToOrderInput({ ...draft, customerId: null });
    } catch (error) {
      expect((error as DraftValidationError).code).toBe("customer_missing");
      expect((error as Error).message).toContain("add_to_draft");
    }
  });

  it("rejects a draft that does not fit the order rules", () => {
    expect(() =>
      draftToOrderInput({
        ...draft,
        items: [
          { productId: "88", quantity: 1 },
          { productId: "88", quantity: 2 },
        ],
      }),
    ).toThrow(DraftValidationError);
    try {
      draftToOrderInput({
        ...draft,
        items: [
          { productId: "88", quantity: 1 },
          { productId: "88", quantity: 2 },
        ],
      });
    } catch (error) {
      expect((error as DraftValidationError).code).toBe("draft_invalid");
    }
  });
});

describe("draft text", () => {
  it("names the retry time in the rate-limit error", () => {
    const message = rateLimitMessage({
      allowed: false,
      limit: 20,
      remaining: 0,
      retryAfterSeconds: 37,
      resetAt: "2026-12-11T10:00:37.000Z",
    });
    expect(message).toContain("20 write calls");
    expect(message).toContain("37 seconds");
    expect(message).toContain("Retrying sooner will not work");
  });

  it("shows a draft's customer, lines and expiry", () => {
    const text = describeDraft({
      draft,
      submitting: false,
      lastOrderId: null,
      expiresAt: "2026-12-12T10:00:00.000Z",
    });
    expect(text).toContain("Customer: 31");
    expect(text).toContain("product 88 x2");
    expect(text).toContain("2026-12-12T10:00:00.000Z");
  });

  it("says when a draft was already submitted", () => {
    expect(
      describeDraft({
        draft: null,
        submitting: false,
        lastOrderId: "700",
        expiresAt: null,
      }),
    ).toContain("order 700");
  });
});
