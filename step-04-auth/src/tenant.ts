import { and, asc, eq } from "drizzle-orm";
import { createDb } from "./db";
import { member, organization, session, user } from "./db/schema";

/**
 * The identity every tool call works with. It is resolved once per request
 * from the verified access token and the database — never from tool input.
 */
export interface UserContext {
  userId: string;
  orgId: string;
  role: "member" | "admin";
  email: string;
  name: string;
}

export type CompanyRole = UserContext["role"];

type Db = ReturnType<typeof createDb>;
type UserRow = typeof user.$inferSelect;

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
 * A user with one membership needs no choice. A user with several must have
 * chosen one for the session the access token was issued from (the token's
 * `sid` claim points at that session). If no valid choice exists the request
 * fails closed: guessing a tenant could show one company another's data.
 */
export function pickMembership<T extends { organizationId: string }>(
  memberships: T[],
  activeOrganizationId: string | null | undefined,
): T {
  if (memberships.length === 0) {
    throw new Error("The caller is not a member of any company");
  }
  if (memberships.length === 1) {
    return memberships[0];
  }
  if (activeOrganizationId) {
    const chosen = memberships.find(
      (membership) => membership.organizationId === activeOrganizationId,
    );
    if (chosen) return chosen;
  }
  throw new Error(
    "The caller belongs to more than one company and has not chosen one for this sign-in",
  );
}

/**
 * Turns the verified token's subject into the caller's company and role.
 *
 * Membership and role are read from D1 on every request, so removing or
 * demoting someone takes effect on their next call. A user with no company yet
 * gets a personal one on first sign-in, which gives every later step a tenant
 * to scope data to. The company is taken from the session named by the token,
 * never from an arbitrary first membership.
 */
export async function resolveUserContext(
  env: Env,
  userId: string,
  sessionId?: string | null,
): Promise<UserContext> {
  const db = createDb(env.AUTH_D1);

  const userRow = await db.query.user.findFirst({ where: eq(user.id, userId) });
  if (!userRow) {
    throw new Error("The signed-in user no longer exists");
  }

  const memberships = await db
    .select()
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(asc(member.createdAt));

  if (memberships.length === 0) {
    return createPersonalCompany(db, userRow, sessionId);
  }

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

  return {
    userId,
    orgId: orgRow.id,
    role: toCompanyRole(chosen.role),
    email: userRow.email,
    name: userRow.name,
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

/**
 * Creates the personal company for a user who has none. The company and
 * membership IDs are derived from the user so two concurrent first calls
 * converge on one tenant instead of creating two.
 */
async function createPersonalCompany(
  db: Db,
  userRow: UserRow,
  sessionId?: string | null,
): Promise<UserContext> {
  const slug = `company-${userRow.id}`;

  await db
    .insert(organization)
    .values({
      id: slug,
      name: `${userRow.name || userRow.email}'s company`,
      slug,
      createdAt: new Date(),
    })
    .onConflictDoNothing();

  // A previous partial write (or another request) may have taken the slug with
  // a different id, so resolve the row that actually exists.
  const orgRow = await db.query.organization.findFirst({
    where: eq(organization.slug, slug),
  });
  if (!orgRow) {
    throw new Error("Could not create the caller's company");
  }

  await db
    .insert(member)
    .values({
      id: `member-${userRow.id}`,
      organizationId: orgRow.id,
      userId: userRow.id,
      // Whoever creates a company administers it. Without this no member of a
      // fresh tenant could ever use an admin-only tool.
      role: "admin",
      createdAt: new Date(),
    })
    .onConflictDoNothing();

  if (sessionId) {
    // Record the choice on the session the token belongs to, so later calls
    // resolve the same company deterministically.
    await db
      .update(session)
      .set({ activeOrganizationId: orgRow.id })
      .where(and(eq(session.id, sessionId), eq(session.userId, userRow.id)));
  }

  return {
    userId: userRow.id,
    orgId: orgRow.id,
    role: "admin",
    email: userRow.email,
    name: userRow.name,
  };
}
