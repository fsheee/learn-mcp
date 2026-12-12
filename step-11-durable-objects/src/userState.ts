import { DurableObject } from "cloudflare:workers";
import { tenantObjectName } from "./tenantNames";

/**
 * Per-user state for the Stockroom sales server.
 *
 * One `UserState` object exists per signed-in user. Its name always comes from
 * the verified token (`org:<orgId>:user:<userId>`), never from tool input, so
 * the same user ID in two companies reaches two different objects and one
 * company can never read another's draft.
 *
 * The object holds two kinds of short-lived state:
 * - a draft order built over several tool calls, and
 * - the timestamps of the user's recent write calls, for an exact limit.
 *
 * Both are written to the object's own storage before a method replies. Class
 * fields are not used: an idle object can be evicted, and its memory is lost
 * while its storage survives. A one-shot alarm clears a draft left untouched
 * for a day, so abandoned drafts do not pile up.
 */

export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 50;
export const MAX_DRAFT_QUANTITY = 10_000;
/** Shown when a draft changes while its order is being saved. */
export const DRAFT_BUSY_MESSAGE =
  "This draft is being submitted. Wait for submit_draft to finish before changing it.";

const DRAFT_KEY = "draft";
const SUBMITTING_KEY = "submitting";
const LAST_ORDER_KEY = "lastOrderId";
const RATE_KEY = "rateCalls";

export interface DraftItem {
  productId: string;
  quantity: number;
}

export interface Draft {
  /** Stable key for idempotent submission; also gives every draft an identity. */
  draftId: string;
  customerId: string | null;
  items: DraftItem[];
  updatedAt: string;
}

export interface AddToDraftInput {
  customerId?: string | null;
  items?: DraftItem[];
}

export interface DraftSnapshot {
  draft: Draft | null;
  submitting: boolean;
  /** The last order a draft was submitted as, when the object still knows it. */
  lastOrderId: string | null;
  /** When the alarm will clear an untouched draft, or null when there is none. */
  expiresAt: string | null;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Whole seconds until the oldest call leaves the window; 0 when allowed. */
  retryAfterSeconds: number;
  /** ISO time when a slot frees up (or when the current window ends). */
  resetAt: string;
}

export type SubmitStart =
  | { status: "empty"; lastOrderId: string | null }
  | { status: "ready"; draft: Draft; retrying: boolean };

export type AddToDraftResult =
  | { status: "ok"; snapshot: DraftSnapshot }
  | { status: "busy"; message: string };

const ID = /^\d+$/;

function assertDraftInput(input: unknown): asserts input is AddToDraftInput {
  if (!input || typeof input !== "object") {
    throw new Error("Invalid draft input.");
  }
  const value = input as AddToDraftInput;
  if (value.customerId === undefined && value.items === undefined) {
    throw new Error("Provide items to add, a customer ID to set, or both.");
  }
  if (value.customerId !== undefined && value.customerId !== null) {
    if (typeof value.customerId !== "string" || !ID.test(value.customerId)) {
      throw new Error("Invalid customer ID in the draft.");
    }
  }
  if (value.items === undefined) return;
  if (!Array.isArray(value.items) || value.items.length === 0) {
    throw new Error("A draft change needs at least one item.");
  }
  if (value.items.length > MAX_DRAFT_ITEMS) {
    throw new Error(`A draft holds at most ${MAX_DRAFT_ITEMS} line items.`);
  }
  for (const item of value.items) {
    if (!item || typeof item !== "object") {
      throw new Error("Invalid draft line item.");
    }
    if (typeof item.productId !== "string" || !ID.test(item.productId)) {
      throw new Error("Invalid product ID in the draft.");
    }
    if (
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_DRAFT_QUANTITY
    ) {
      throw new Error(
        `Each draft quantity must be a whole number from 1 to ${MAX_DRAFT_QUANTITY}.`,
      );
    }
  }
}

export class UserState extends DurableObject<Env> {
  /**
   * Records one write call and says whether it is allowed.
   *
   * The object serves one request at a time, so two simultaneous calls cannot
   * both read the same old count. The accepted call is written before the
   * method returns; a rejected call does not consume a slot.
   */
  async consumeWrite(): Promise<RateLimitResult> {
    const now = Date.now();
    const stored = (await this.ctx.storage.get<number[]>(RATE_KEY)) ?? [];
    const calls = stored.filter((at) => now - at < WRITE_WINDOW_MS);

    if (calls.length >= WRITE_LIMIT) {
      // Keep the pruned list, so a later call starts from a smaller set.
      await this.ctx.storage.put(RATE_KEY, calls);
      const resetAt = calls[0] + WRITE_WINDOW_MS;
      return {
        allowed: false,
        limit: WRITE_LIMIT,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
        resetAt: new Date(resetAt).toISOString(),
      };
    }

    calls.push(now);
    await this.ctx.storage.put(RATE_KEY, calls);
    return {
      allowed: true,
      limit: WRITE_LIMIT,
      remaining: WRITE_LIMIT - calls.length,
      retryAfterSeconds: 0,
      resetAt: new Date(calls[0] + WRITE_WINDOW_MS).toISOString(),
    };
  }

  async getDraft(): Promise<DraftSnapshot> {
    return this.snapshot();
  }

  /**
   * Adds items to the draft and, optionally, sets the customer.
   *
   * The same product sent again adds to its quantity instead of creating a
   * second line, because `create_order` accepts one line per product. Every
   * change pushes the clean-up alarm 24 hours out.
   */
  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    assertDraftInput(input);

    // Changing the draft while its order is being saved would lose the change
    // when the submit clears the draft. Refuse instead of overwriting it.
    if ((await this.ctx.storage.get<boolean>(SUBMITTING_KEY)) === true) {
      return { status: "busy", message: DRAFT_BUSY_MESSAGE };
    }

    const existing = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    const quantities = new Map(
      (existing?.items ?? []).map((item) => [item.productId, item.quantity]),
    );
    for (const item of input.items ?? []) {
      const next = (quantities.get(item.productId) ?? 0) + item.quantity;
      if (next > MAX_DRAFT_QUANTITY) {
        throw new Error(
          `A draft product quantity may not exceed ${MAX_DRAFT_QUANTITY}.`,
        );
      }
      quantities.set(item.productId, next);
    }

    const now = new Date().toISOString();
    const draft: Draft = {
      draftId: existing?.draftId ?? crypto.randomUUID(),
      customerId:
        input.customerId !== undefined
          ? input.customerId
          : (existing?.customerId ?? null),
      items: [...quantities].map(([productId, quantity]) => ({
        productId,
        quantity,
      })),
      updatedAt: now,
    };

    await this.ctx.storage.put(DRAFT_KEY, draft);
    // A new draft starts a new submission identity.
    await this.ctx.storage.delete(LAST_ORDER_KEY);
    await this.ctx.storage.put(SUBMITTING_KEY, false);
    await this.scheduleExpiry(draft);

    return { status: "ok", snapshot: await this.snapshot() };
  }

  async clearDraft(): Promise<{ cleared: boolean; snapshot: DraftSnapshot }> {
    const cleared = (await this.ctx.storage.get<Draft>(DRAFT_KEY)) !== undefined;
    await this.ctx.storage.delete([DRAFT_KEY, SUBMITTING_KEY, LAST_ORDER_KEY]);
    await this.ctx.storage.deleteAlarm();
    return { cleared, snapshot: await this.snapshot() };
  }

  /**
   * Marks a draft as being submitted and returns it.
   *
   * A retry after a lost reply sees `retrying: true` and the same `draftId`.
   * The caller uses that ID as the order's idempotency key, so the database
   * returns the first order instead of creating a second one.
   */
  async beginSubmit(): Promise<SubmitStart> {
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    if (!draft) {
      return {
        status: "empty",
        lastOrderId: (await this.ctx.storage.get<string>(LAST_ORDER_KEY)) ?? null,
      };
    }

    const submitting =
      (await this.ctx.storage.get<boolean>(SUBMITTING_KEY)) === true;
    if (!submitting) {
      await this.ctx.storage.put(SUBMITTING_KEY, true);
    }
    return { status: "ready", draft, retrying: submitting };
  }

  /** Clears the draft after the order is saved and remembers its ID. */
  async finishSubmit(orderId: string): Promise<DraftSnapshot> {
    await this.ctx.storage.put(LAST_ORDER_KEY, orderId);
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.put(SUBMITTING_KEY, false);
    await this.ctx.storage.deleteAlarm();
    return this.snapshot();
  }

  /** Puts the draft back when the database write failed. */
  async cancelSubmit(): Promise<DraftSnapshot> {
    await this.ctx.storage.put(SUBMITTING_KEY, false);
    return this.snapshot();
  }

  /** Clears a draft left untouched for a day, and nothing else. */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>(DRAFT_KEY);
    if (!draft) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const touchedAt = Date.parse(draft.updatedAt);
    if (!Number.isFinite(touchedAt)) {
      await this.ctx.storage.delete([DRAFT_KEY, SUBMITTING_KEY, LAST_ORDER_KEY]);
      return;
    }

    if (Date.now() - touchedAt >= DRAFT_TTL_MS) {
      await this.ctx.storage.delete([DRAFT_KEY, SUBMITTING_KEY, LAST_ORDER_KEY]);
      return;
    }

    // The draft was touched after this alarm was set; wait out the new window.
    await this.scheduleExpiry(draft);
  }

  private async scheduleExpiry(draft: Draft): Promise<void> {
    await this.ctx.storage.setAlarm(
      Date.parse(draft.updatedAt) + DRAFT_TTL_MS,
    );
  }

  private async snapshot(): Promise<DraftSnapshot> {
    const draft = (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
    return {
      draft,
      submitting:
        (await this.ctx.storage.get<boolean>(SUBMITTING_KEY)) === true,
      lastOrderId:
        (await this.ctx.storage.get<string>(LAST_ORDER_KEY)) ?? null,
      expiresAt: draft
        ? new Date(Date.parse(draft.updatedAt) + DRAFT_TTL_MS).toISOString()
        : null,
    };
  }
}

/**
 * Returns the signed-in user's object.
 *
 * The name comes from the already-verified company and user IDs through the
 * step 7 helper, so no tool argument can choose (or guess) an object.
 */
export function getUserState(
  env: Pick<Env, "USER_STATE">,
  ctx: { orgId: string; userId: string },
): DurableObjectStub<UserState> {
  const name = tenantObjectName(ctx);
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}
