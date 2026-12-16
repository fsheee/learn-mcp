import { and, eq, gt } from "drizzle-orm";
import { createDb } from "./db";
import { invitation, member, organization } from "./db/schema";

type Db = ReturnType<typeof createDb>;

/**
 * The fields the sign-up hook provides. Keeping this narrow means the hook can
 * pass Better Auth's user object without a cast, and the function stays easy to
 * test with a plain object.
 */
export interface NewUser {
  id: string;
  name: string;
  email: string;
}

/**
 * Gives a brand-new user a personal company so they have a tenant to work in.
 *
 * This runs at sign-up, not on the first tool call. That difference matters:
 * a removed member who still has a valid token must be refused, not handed a
 * fresh company. A user who already has a pending invitation is skipped,
 * because they are joining an existing company rather than starting one.
 *
 * The account is identified by its email address, which the user table keeps
 * unique, so one email means one user row and one company. The company ID is
 * derived from that user's unique ID and never from the email, name or any
 * other field a person can repeat: two people may both be called "Afsheen" and
 * still get separate companies, because each signed up with a different email
 * and so has a different user ID. The derived ID also means two concurrent
 * sign-up attempts for the same user converge on one tenant instead of two.
 */
export async function createPersonalCompanyForUser(
  db: Db,
  userRow: NewUser,
): Promise<void> {
  const pendingInvitation = await db.query.invitation.findFirst({
    where: and(
      eq(invitation.email, userRow.email),
      eq(invitation.status, "pending"),
      gt(invitation.expiresAt, new Date()),
    ),
  });
  if (pendingInvitation) return;

  // Label the company with the part of the email before the "@", so
  // afsheen1@gmail.com and afsheen2@gmail.com do not both appear as
  // "Afsheen's company". The label is only for humans: the ID below is what
  // keeps the two companies apart.
  const emailLabel = userRow.email.split("@")[0]?.trim() ?? "";
  const label = emailLabel || userRow.name.trim() || userRow.email;

  const slug = `company-${userRow.id}`;

  await db
    .insert(organization)
    .values({
      id: slug,
      name: `${label}'s company`,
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
    throw new Error("Could not create the new user's company");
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
}
