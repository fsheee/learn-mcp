import { z } from "zod";
import {
  createOrderSchema,
  type CreateOrderInput,
} from "./sales";
import type { Draft, DraftSnapshot, RateLimitResult } from "../userState";

/**
 * Input schemas and text for the draft-order tools.
 *
 * The schemas are what the model sees, so they are deliberately tight: numeric
 * IDs only, whole positive quantities, at most 50 lines. The draft itself lives
 * in the user's Durable Object; this module never touches storage or the
 * database.
 */

export const addToDraftSchema = z
  .object({
    customerId: z
      .string()
      .regex(/^\d+$/, "Use the numeric customer ID returned by list_customers")
      .nullable()
      .optional(),
    // Optional so a rep who has already added products can set or change the
    // customer in a second call, without resending the whole basket.
    items: z
      .array(
        z
          .object({
            productId: z
              .string()
              .regex(
                /^\d+$/,
                "Use the numeric product ID returned by list_products",
              ),
            quantity: z.number().int().positive().max(10_000),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .optional(),
  })
  .strict()
  .refine(
    (value) => value.customerId !== undefined || value.items !== undefined,
    "Provide items to add, a customer ID to set, or both.",
  );

export type AddToDraftToolInput = z.infer<typeof addToDraftSchema>;

export class DraftValidationError extends Error {
  constructor(
    readonly code: "customer_missing" | "draft_invalid",
    message: string,
  ) {
    super(message);
    this.name = "DraftValidationError";
  }
}

/**
 * Turns a stored draft into `create_order`'s own input, so a draft is checked
 * by exactly the rules a direct order is. The draft's line items are already
 * merged, but running the schema keeps one validation path.
 */
export function draftToOrderInput(draft: Draft): CreateOrderInput {
  if (draft.items.length === 0) {
    throw new DraftValidationError(
      "draft_invalid",
      "The draft has no products yet. Call add_to_draft with items, then submit again.",
    );
  }
  if (!draft.customerId) {
    throw new DraftValidationError(
      "customer_missing",
      "The draft has no customer yet. Call add_to_draft with a customerId, then submit again.",
    );
  }

  const parsed = createOrderSchema.safeParse({
    customerId: draft.customerId,
    items: draft.items,
  });
  if (!parsed.success) {
    throw new DraftValidationError(
      "draft_invalid",
      parsed.error.issues[0]?.message ?? "The draft is not a valid order.",
    );
  }
  return parsed.data;
}

/** A short text summary that clients without widgets can read. */
export function describeDraft(snapshot: DraftSnapshot): string {
  const { draft, submitting, lastOrderId, expiresAt } = snapshot;

  if (!draft) {
    if (lastOrderId) {
      return `No draft order. The last draft was already submitted as order ${lastOrderId}.`;
    }
    return "No draft order yet. Add products with add_to_draft.";
  }

  const lines =
    draft.items.length === 0
      ? "  (none yet)"
      : draft.items
          .map((item) => `  - product ${item.productId} x${item.quantity}`)
          .join("\n");
  return (
    `Draft ${draft.draftId}\n` +
    `Customer: ${draft.customerId ?? "not set"}\n` +
    `Items:\n${lines}\n` +
    `Last updated: ${draft.updatedAt}\n` +
    `Expires if untouched: ${expiresAt ?? "not scheduled"}` +
    (submitting ? "\nA submission is already in progress; retrying it is safe." : "")
  );
}

/** The clear, recoverable error every write tool returns at the limit. */
export function rateLimitMessage(result: RateLimitResult): string {
  return (
    `Rate limit reached: ${result.limit} write calls per user per minute. ` +
    `Try again in ${result.retryAfterSeconds} seconds (around ${result.resetAt}). ` +
    "Retrying sooner will not work."
  );
}
