/**
 * Tenant-scoped names, with no database or framework imports.
 *
 * `tenant.ts` resolves a request's company, role and tier from D1 and Drizzle.
 * This module only turns already-verified IDs into keys and object names, so
 * the Durable Object class (which the Worker's entry point exports) can use the
 * same helpers without loading the database stack at startup.
 */

/** The tenant fields every background message, Workflow and task carries. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

// IDs from Better Auth and the database are letters, digits, dots, dashes and
// underscores. Rejecting a colon keeps one part from pretending to be two and
// keeps keys predictable across steps.
const KEY_PART = /^[A-Za-z0-9._-]+$/;

function assertKeyPart(value: string, label: string): void {
  if (!KEY_PART.test(value)) {
    throw new Error(`Invalid ${label} in a tenant-scoped name`);
  }
}

/**
 * Builds a KV key or cache key that starts with the company:
 * `org:<orgId>:settings`. Two companies can never share an entry.
 */
export function tenantKey(
  ctx: { orgId: string },
  ...parts: string[]
): string {
  assertKeyPart(ctx.orgId, "company ID");
  for (const part of parts) assertKeyPart(part, "key part");
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * Builds a Durable Object name. Per-user state gets
 * `org:<orgId>:user:<userId>`; company-wide state gets `org:<orgId>`.
 * Never build an object name from tool input.
 */
export function tenantObjectName(
  ctx: { orgId: string; userId: string },
  scope: "user" | "company" = "user",
): string {
  assertKeyPart(ctx.orgId, "company ID");
  if (scope === "company") return `org:${ctx.orgId}`;
  assertKeyPart(ctx.userId, "user ID");
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Returns the envelope a queue message, Workflow parameter, task or event
 * carries. The handler re-checks membership and role before acting on it.
 */
export function tenantEnvelope(
  ctx: { orgId: string; userId: string; requestId: string },
): TenantEnvelope {
  assertKeyPart(ctx.orgId, "company ID");
  assertKeyPart(ctx.userId, "user ID");
  assertKeyPart(ctx.requestId, "request ID");
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: ctx.requestId,
  };
}
