import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import { createAuth } from "./auth";
import { createDb } from "./db";
import { invitation, member, organization, user } from "./db/schema";
import { assertAdmin } from "./notes";
import { toCompanyRole, type UserContext } from "./tenant";

/**
 * Company membership and invitations.
 *
 * The company always comes from the verified context. No tool accepts a
 * company or user ID, so a model cannot invite into, or remove from, a company
 * other than the one its token speaks for.
 *
 * Invitations are written through Better Auth's database adapter because the
 * organization plugin owns those tables and their defaults. The plugin's HTTP
 * endpoints expect a signed-in browser session, which a connector call does
 * not have, so the tool checks the caller's admin role itself before writing.
 */

export interface MyCompany {
  id: string;
  name: string;
  slug: string;
  role: string;
  active: boolean;
}

export interface ListMyCompaniesResult {
  companies: MyCompany[];
  activeCompanyId: string;
  chooseCompanyUrl: string;
  note: string;
  cacheScope: "private";
}

export const inviteMemberSchema = z
  .object({
    email: z.string().email().max(254),
    role: z.enum(["member", "admin"]).default("member"),
  })
  .strict();

export const removeMemberSchema = z
  .object({
    email: z.string().email().max(254),
  })
  .strict();

export type InviteMemberInput = z.infer<typeof inviteMemberSchema>;
export type RemoveMemberInput = z.infer<typeof removeMemberSchema>;

export class MemberValidationError extends Error {
  readonly code = "invalid_member";

  constructor(message: string) {
    super(message);
    this.name = "MemberValidationError";
  }
}

export interface NewInvitation {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  status: "pending";
  expiresAt: Date;
  createdAt: Date;
  inviterId: string;
}

/** The two writes this module needs, so tests can supply a fake. */
export interface MemberWriter {
  createInvitation(row: NewInvitation): Promise<void>;
  deleteMember(memberId: string): Promise<void>;
}

/**
 * Builds the production writer on Better Auth's database adapter. The adapter
 * is the same one the organization plugin uses, so invitations created here
 * behave exactly like invitations created through the plugin's own endpoints.
 */
export async function createMemberWriter(env: Env): Promise<MemberWriter> {
  const auth = createAuth(env);
  const context = await auth.$context;

  return {
    async createInvitation(row) {
      await context.adapter.create({
        model: "invitation",
        data: row,
        forceAllowId: true,
      });
    },
    async deleteMember(memberId) {
      await context.adapter.delete({
        model: "member",
        where: [{ field: "id", value: memberId }],
      });
    },
  };
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Lists the caller's companies. The token still speaks for one company, so the
 * tool explains how to change it rather than changing it itself.
 */
export async function listMyCompanies(
  env: Env,
  ctx: UserContext,
): Promise<ListMyCompaniesResult> {
  const db = createDb(env.AUTH_D1);
  const rows = await db
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, ctx.userId))
    .orderBy(asc(organization.name));

  return {
    companies: rows.map((row) => ({
      ...row,
      active: row.id === ctx.orgId,
    })),
    activeCompanyId: ctx.orgId,
    chooseCompanyUrl: new URL("/choose-company", env.BETTER_AUTH_URL).toString(),
    note:
      "This connection acts for one company. To work in another, open the company page, choose it, then reconnect from Claude or ChatGPT so a new token is issued.",
    cacheScope: "private",
  };
}

/**
 * Admin-only: invites someone to the caller's company by email.
 *
 * No email is sent. The tool returns an acceptance link for the admin to pass
 * on, and the invitee accepts on the server's signed-in page. The link is a
 * secret: anyone who can open it as the invited email can join.
 */
export async function inviteMember(
  env: Env,
  ctx: UserContext,
  input: InviteMemberInput,
  providedWriter?: MemberWriter,
): Promise<{
  invitation: {
    id: string;
    email: string;
    role: string;
    status: string;
    expiresAt: string;
    acceptUrl: string;
  };
  alreadyPending: boolean;
  cacheScope: "private";
}> {
  assertAdmin(ctx);

  const email = input.email.trim().toLowerCase();
  if (email === ctx.email.trim().toLowerCase()) {
    throw new MemberValidationError(
      "You are already a member of this company, so you cannot invite yourself.",
    );
  }

  const db = createDb(env.AUTH_D1);
  const existingMember = await db
    .select({ userId: member.userId })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(
      and(eq(member.organizationId, ctx.orgId), eq(user.email, email)),
    )
    .limit(1);
  if (existingMember.length > 0) {
    throw new MemberValidationError(
      "That email already belongs to a member of this company.",
    );
  }

  const pending = await db.query.invitation.findFirst({
    where: and(
      eq(invitation.organizationId, ctx.orgId),
      eq(invitation.email, email),
      eq(invitation.status, "pending"),
      gt(invitation.expiresAt, new Date()),
    ),
  });

  if (pending) {
    return {
      invitation: {
        id: pending.id,
        email: pending.email,
        role: pending.role ?? "member",
        status: pending.status,
        expiresAt: pending.expiresAt.toISOString(),
        acceptUrl: acceptUrl(env, pending.id),
      },
      alreadyPending: true,
      cacheScope: "private",
    };
  }

  const writer = providedWriter ?? (await createMemberWriter(env));
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

  await writer.createInvitation({
    id,
    organizationId: ctx.orgId,
    email,
    role: input.role,
    status: "pending",
    expiresAt,
    createdAt: new Date(),
    inviterId: ctx.userId,
  });

  return {
    invitation: {
      id,
      email,
      role: input.role,
      status: "pending",
      expiresAt: expiresAt.toISOString(),
      acceptUrl: acceptUrl(env, id),
    },
    alreadyPending: false,
    cacheScope: "private",
  };
}

/**
 * Admin-only: removes a member by email.
 *
 * The next request from that person fails because the tenant module no longer
 * finds their membership, even if their token has not expired. The tool refuses
 * to remove the caller and refuses to remove the last admin, so a company
 * cannot lock itself out.
 */
export async function removeMember(
  env: Env,
  ctx: UserContext,
  input: RemoveMemberInput,
  providedWriter?: MemberWriter,
): Promise<{
  removed: { userId: string; email: string; name: string };
  cacheScope: "private";
}> {
  assertAdmin(ctx);

  const email = input.email.trim().toLowerCase();
  const db = createDb(env.AUTH_D1);

  const rows = await db
    .select({
      memberId: member.id,
      userId: member.userId,
      role: member.role,
      email: user.email,
      name: user.name,
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, ctx.orgId), eq(user.email, email)))
    .limit(1);

  const target = rows[0];
  if (!target) {
    throw new MemberValidationError(
      "No member of this company has that email address.",
    );
  }
  if (target.userId === ctx.userId) {
    throw new MemberValidationError(
      "You cannot remove yourself. Ask another admin of the company.",
    );
  }

  // The owner holds the company itself, not just a role in it. Removing them
  // would leave the company without its owner, so ownership must be transferred
  // (or the company closed) first.
  if (target.role === "owner") {
    throw new MemberValidationError(
      "You cannot remove the company's owner. Transfer ownership first, or close the company.",
    );
  }

  if (toCompanyRole(target.role) === "admin") {
    const admins = await db
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, ctx.orgId),
          inArray(member.role, ["owner", "admin"]),
        ),
      );
    if (admins.length <= 1) {
      throw new MemberValidationError(
        "You cannot remove the last admin of the company.",
      );
    }
  }

  const writer = providedWriter ?? (await createMemberWriter(env));
  await writer.deleteMember(target.memberId);

  return {
    removed: {
      userId: target.userId,
      email: target.email,
      name: target.name,
    },
    cacheScope: "private",
  };
}

function acceptUrl(env: Env, invitationId: string): string {
  return new URL(
    `/accept-invitation?id=${encodeURIComponent(invitationId)}`,
    env.BETTER_AUTH_URL,
  ).toString();
}
