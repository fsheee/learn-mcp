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

// Tenant-scoped names live in their own module with no database imports. The
// Durable Object class is exported from the Worker's entry point, so importing
// this file must not drag Drizzle, pg and Better Auth into startup. They are
// re-exported here so every existing import from "./tenant" keeps working.
export {
  tenantKey,
  tenantObjectName,
  tenantEnvelope,
} from "./tenantNames";
export type { TenantEnvelope } from "./tenantNames";
