import { eq } from "drizzle-orm";
import { createDb } from "./db";
import { member, organization, user } from "./db/schema";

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

/**
 * Turns the verified token's subject into the caller's company and role.
 *
 * Membership and role are read from D1 on every request, so removing or
 * demoting someone takes effect on their next call. A user with no company yet
 * gets a personal one on first sign-in, which gives every later step a tenant
 * to scope data to.
 */
export async function resolveUserContext(env: Env, userId: string): Promise<UserContext> {
  const db = createDb(env.AUTH_D1);

  const userRow = await db.query.user.findFirst({ where: eq(user.id, userId) });
  if (!userRow) {
    throw new Error(`No user found for token subject ${userId}`);
  }

  const memberRow = await db.query.member.findFirst({
    where: eq(member.userId, userId),
  });

  if (memberRow) {
    const orgRow = await db.query.organization.findFirst({
      where: eq(organization.id, memberRow.organizationId),
    });
    if (!orgRow) {
      throw new Error(`Membership points at a missing company (${memberRow.organizationId})`);
    }
    return {
      userId,
      orgId: orgRow.id,
      role: memberRow.role === "admin" ? "admin" : "member",
      email: userRow.email,
      name: userRow.name,
    };
  }

  // First sign-in: create a personal company and make this user its member.
  const orgId = crypto.randomUUID();
  await db.insert(organization).values({
    id: orgId,
    name: `${userRow.name || userRow.email}'s company`,
    slug: `company-${userId}`,
    createdAt: new Date(),
  });
  await db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId: orgId,
    userId,
    role: "member",
    createdAt: new Date(),
  });

  return {
    userId,
    orgId,
    role: "member",
    email: userRow.email,
    name: userRow.name,
  };
}
