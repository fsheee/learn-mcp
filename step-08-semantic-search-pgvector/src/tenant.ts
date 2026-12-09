import { asc, eq } from "drizzle-orm";
import { createDb } from "./db";
import { member, organization, session, user } from "./db/schema";
import { readTenantTier } from "./db/tenantRegistry";

/**
 * How a company's data is isolated. Most companies share tables with row-level
 * security; an enterprise company has its own database.
 */
export type TenantTier = "shared" | "enterprise";

/**
 * The identity every tool call works with. It is resolved once per request
 * from the verified access token and the database — never from tool input.
 */
export interface UserContext {
  userId: string;
  orgId: string;
  role: "member" | "admin";
  tier: TenantTier;
  email: string;
  name: string;
  /** Correlates logs and any background work started by this request. */
  requestId: string;
}

export type CompanyRole = UserContext["role"];

/** The tenant fields every background message, Workflow and task carries. */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/** Resolves a company's isolation tier. Tests pass a fake; production reads Neon. */
export type TierResolver = (orgId: string) => Promise<TenantTier>;

type Db = ReturnType<typeof createDb>;

/**
 * Maps a Better Auth organization role to the two roles this server enforces.
 *
 * Better Auth's organization plugin uses `owner`, `admin` and `member`. An
 * owner administers the company just as an admin does, so both map to the
 * privileged role here. Any other (for example a custom) role gets the least
 * privilege rather than being trusted because it is unfamiliar.
 */
export function toCompanyRole(role: string | null | undefined): CompanyRole {
  return role === "owner" || role === "admin" ? "admin" : "member";
}

/**
 * Chooses the company a request acts for.
 *
 * The session records the company the user chose when they connected. That
 * choice is authoritative: if it no longer names one of the user's
 * memberships, the request fails closed instead of silently falling back to
 * another company. A single membership with no recorded choice is unambiguous,
 * so it is used; several memberships with no choice are refused.
 */
export function pickMembership<T extends { organizationId: string }>(
  memberships: T[],
  activeOrganizationId: string | null | undefined,
): T {
  if (memberships.length === 0) {
    throw new Error("The caller is not a member of any company");
  }
  if (activeOrganizationId) {
    const chosen = memberships.find(
      (membership) => membership.organizationId === activeOrganizationId,
    );
    if (chosen) return chosen;
    throw new Error(
      "The caller is no longer a member of the company chosen for this sign-in",
    );
  }
  if (memberships.length === 1) {
    return memberships[0];
  }
  throw new Error(
    "The caller belongs to more than one company and has not chosen one for this sign-in",
  );
}

/**
 * Turns the verified token's subject into the caller's company, role and tier.
 *
 * Membership and role are read from D1 on every request, so removing or
 * demoting someone takes effect on their next call. A user with no company is
 * refused: a personal company is created at sign-up, not on demand, so a
 * removed member cannot obtain a new one by calling a tool.
 */
export async function resolveUserContext(
  env: Env,
  userId: string,
  sessionId?: string | null,
  resolveTier: TierResolver = readTenantTier,
): Promise<UserContext> {
  const db = createDb(env.AUTH_D1);
  const requestId = crypto.randomUUID();

  const userRow = await db.query.user.findFirst({ where: eq(user.id, userId) });
  if (!userRow) {
    throw new Error("The signed-in user no longer exists");
  }

  const memberships = await db
    .select()
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(asc(member.createdAt));

  const activeOrganizationId =
    sessionId === undefined || sessionId === null
      ? null
      : await readActiveOrganization(db, userId, sessionId);

  const chosen = pickMembership(memberships, activeOrganizationId);
  const orgRow = await db.query.organization.findFirst({
    where: eq(organization.id, chosen.organizationId),
  });
  if (!orgRow) {
    throw new Error("The caller's company record is missing");
  }

  const tier = await resolveTier(orgRow.id);
  if (tier !== "shared" && tier !== "enterprise") {
    throw new Error("The caller's company has an unknown isolation tier");
  }

  return {
    userId,
    orgId: orgRow.id,
    role: toCompanyRole(chosen.role),
    tier,
    email: userRow.email,
    name: userRow.name,
    requestId,
  };
}

/**
 * Reads the company the user chose for the session the token was issued from.
 * The session must belong to the token's subject; a `sid` naming someone
 * else's session is ignored, not trusted.
 */
async function readActiveOrganization(
  db: Db,
  userId: string,
  sessionId: string,
): Promise<string | null> {
  const sessionRow = await db.query.session.findFirst({
    where: eq(session.id, sessionId),
  });
  if (!sessionRow || sessionRow.userId !== userId) return null;
  return sessionRow.activeOrganizationId ?? null;
}

// ---------------------------------------------------------------------------
// Tenant-scoped names
// ---------------------------------------------------------------------------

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
  ctx: Pick<UserContext, "orgId">,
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
  ctx: Pick<UserContext, "orgId" | "userId">,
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
  ctx: Pick<UserContext, "orgId" | "userId" | "requestId">,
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
