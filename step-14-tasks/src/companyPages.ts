import { asc, eq } from "drizzle-orm";
import type { Auth } from "./auth";
import { createDb } from "./db";
import { invitation, member, organization, user as userTable } from "./db/schema";
import { html, sameOrigin } from "./http";
import {
  acceptInvitationPage,
  companyPickerPage,
  createCompanyPage,
  errorPage,
  noticePage,
  type CompanyChoice,
} from "./pages";

/**
 * The pages a person opens in a browser rather than in an AI client.
 *
 * `/choose-company` changes which company the next connection speaks for,
 * `/create-company` adds a company and makes the signed-in user its owner, and
 * `/accept-invitation` accepts an invitation after checking that the signed-in
 * user's email is the invited one. All of them act on the browser session
 * cookie, not on the connector's OAuth token, which is why they live outside
 * `/mcp`.
 */

export async function handleChooseCompany(
  request: Request,
  auth: Auth,
  env: Env,
): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return html(
      noticePage(
        "Sign in first",
        "Open the sign-in page, then return to this page to choose a company.",
        new URL("/sign-in", env.BETTER_AUTH_URL).toString(),
        "Sign in",
      ),
      401,
    );
  }

  const db = createDb(env.AUTH_D1);
  const companies = await listMemberships(db, session.user.id);

  if (request.method === "GET") {
    // The create-company page redirects here with ?created=1. The text is
    // fixed rather than read from the query string, so a crafted link cannot
    // put its own words on the page.
    const created = new URL(request.url).searchParams.get("created") === "1";
    return html(
      companyPickerPage(
        companies,
        session.session.activeOrganizationId ?? "",
        undefined,
        created
          ? "Company created. Choose it below, then reconnect from Claude or ChatGPT."
          : undefined,
      ),
    );
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  const form = await request.formData();
  const orgId = String(form.get("orgId") ?? "");
  const chosen = companies.find((company) => company.id === orgId);
  if (!chosen) {
    // The database check is repeated by Better Auth; this one only gives a
    // clearer message and avoids a pointless call.
    return html(errorPage("You are not a member of that company."), 403);
  }

  try {
    await auth.api.setActiveOrganization({
      body: { organizationId: chosen.id },
      headers: request.headers,
    });
  } catch (error) {
    return html(errorPage(errorMessage(error, "The company could not be changed.")), 400);
  }

  return html(
    noticePage(
      "Company updated",
      `Your next connection will act for ${chosen.name}. Reconnect from Claude or ChatGPT so a new token is issued for that company.`,
      new URL("/choose-company", env.BETTER_AUTH_URL).toString(),
      "Choose another company",
    ),
  );
}

/**
 * GET shows the form; POST creates a company for the signed-in user.
 *
 * Creation goes through Better Auth's organization plugin (`createOrganization`)
 * rather than writing rows directly, so the company, its membership row and the
 * creator's owner role are written the same way the plugin writes them
 * everywhere else. The creator becomes the company's `owner`, which this server
 * treats as an admin (`toCompanyRole`).
 *
 * Nothing about the existing companies changes: no row is updated or deleted,
 * and the session keeps the company it was working in, because
 * `keepCurrentActiveOrganization` is passed. Otherwise the plugin would make the
 * new company active and a live connection would silently move to another
 * tenant. The user chooses the new company explicitly on `/choose-company`.
 */
export async function handleCreateCompany(
  request: Request,
  auth: Auth,
  env: Env,
): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return html(
      noticePage(
        "Sign in first",
        "Open the sign-in page, then return to this page to create a company.",
        new URL("/sign-in", env.BETTER_AUTH_URL).toString(),
        "Sign in",
      ),
      401,
    );
  }

  if (request.method === "GET") {
    return html(createCompanyPage());
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  const form = await request.formData();
  // Collapse runs of whitespace so "Stockroom  Company B" and "Stockroom
  // Company B" do not become two look-alike companies on the picker.
  const name = String(form.get("name") ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length === 0 || name.length > 64) {
    return html(
      createCompanyPage("Enter a company name of 1 to 64 characters."),
      400,
    );
  }

  try {
    await auth.api.createOrganization({
      body: {
        name,
        slug: companySlug(name),
        // Keep the company this session is acting for. Choosing the new one is
        // a separate, explicit step on /choose-company.
        keepCurrentActiveOrganization: true,
      },
      headers: request.headers,
    });
  } catch (error) {
    return html(
      createCompanyPage(errorMessage(error, "The company could not be created.")),
      400,
    );
  }

  // 303 turns the form POST into a GET of the picker, so a refresh does not
  // create the company a second time.
  return Response.redirect(
    new URL("/choose-company?created=1", env.BETTER_AUTH_URL).toString(),
    303,
  );
}

/**
 * Builds a slug for a new company. The name is human-readable and may repeat,
 * but the slug must be unique (Better Auth enforces it), so a short random
 * suffix is appended.
 */
function companySlug(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${base || "company"}-${suffix}`;
}

export async function handleAcceptInvitation(
  request: Request,
  auth: Auth,
  env: Env,
): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return html(
      noticePage(
        "Sign in first",
        "Open the sign-in page, then return to this invitation link to accept it.",
        new URL("/sign-in", env.BETTER_AUTH_URL).toString(),
        "Sign in",
      ),
      401,
    );
  }

  const url = new URL(request.url);
  const id =
    request.method === "POST"
      ? String((await request.formData()).get("id") ?? "")
      : (url.searchParams.get("id") ?? "");

  if (!id) {
    return html(errorPage("This invitation link is missing its invitation ID."), 400);
  }

  const db = createDb(env.AUTH_D1);
  const rows = await db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      companyName: organization.name,
      inviterName: userTable.name,
    })
    .from(invitation)
    .innerJoin(organization, eq(invitation.organizationId, organization.id))
    .innerJoin(userTable, eq(invitation.inviterId, userTable.id))
    .where(eq(invitation.id, id))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return html(noticePage("Invitation not found", "This invitation does not exist or has been cancelled."), 404);
  }

  if (row.status !== "pending" || row.expiresAt.getTime() <= Date.now()) {
    return html(
      noticePage(
        "Invitation no longer valid",
        "This invitation has already been used, cancelled or expired. Ask the company admin to send a new one.",
      ),
      400,
    );
  }

  if (row.email.trim().toLowerCase() !== session.user.email.trim().toLowerCase()) {
    return html(
      noticePage(
        "Wrong account",
        `This invitation was sent to ${row.email}. Sign in with that email address to accept it.`,
      ),
      403,
    );
  }

  if (request.method === "GET") {
    return html(
      acceptInvitationPage(
        {
          id: row.id,
          email: row.email,
          role: row.role ?? "member",
          expiresAt: row.expiresAt.toISOString(),
        },
        row.companyName,
        row.inviterName,
      ),
    );
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  try {
    await auth.api.acceptInvitation({
      body: { invitationId: row.id },
      headers: request.headers,
    });
  } catch (error) {
    return html(errorPage(errorMessage(error, "The invitation could not be accepted.")), 400);
  }

  return html(
    noticePage(
      "You joined the company",
      `You are now a member of ${row.companyName}. Reconnect from Claude or ChatGPT so your next token speaks for it.`,
      new URL("/choose-company", env.BETTER_AUTH_URL).toString(),
      "Choose a company",
    ),
  );
}

type Db = ReturnType<typeof createDb>;

async function listMemberships(
  db: Db,
  userId: string,
): Promise<CompanyChoice[]> {
  const rows = await db
    .select({
      id: organization.id,
      name: organization.name,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, userId))
    .orderBy(asc(organization.name));

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    role: row.role,
  }));
}

/** Reads a readable message from a Better Auth API error without leaking internals. */
function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const body = "body" in error ? (error as { body?: unknown }).body : undefined;
    if (body && typeof body === "object" && "message" in body) {
      const message = (body as { message?: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
    if ("message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && message.length > 0) return message;
    }
  }
  return fallback;
}
