import { and, eq } from "drizzle-orm";
import { createDb } from "./db";
import { member, user } from "./db/schema";
import type { UserContext } from "./tenant";

/**
 * This module now only provides admin utilities for company members.
 * The KV-backed notes have been replaced with Neon-backed sales data tools.
 * The notes code was removed in step 05 when adding Neon Postgres.
 */

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

export class ForbiddenError extends Error {
  readonly code = "forbidden";

  constructor(message: string) {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** Throws unless the caller is an admin of their company. */
export function assertAdmin(
  ctx: UserContext,
  action = "manage company members",
): void {
  if (ctx.role !== "admin") {
    throw new ForbiddenError(
      `Only an admin of this company may ${action}. Ask an admin to change your role.`,
    );
  }
}

/**
 * Admin-only: lists the people in the caller's company from D1. The company
 * comes from the verified token, never from the request body.
 */
export async function listCompanyMembers(
  env: Env,
  ctx: UserContext,
): Promise<CompanyMember[]> {
  assertAdmin(ctx);

  const db = createDb(env.AUTH_D1);
  return db
    .select({
      userId: member.userId,
      name: user.name,
      email: user.email,
      role: member.role,
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, ctx.orgId)));
}
