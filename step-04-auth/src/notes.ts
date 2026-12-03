import { and, eq } from "drizzle-orm";
import { createDb } from "./db";
import { member, user } from "./db/schema";
import type { UserContext } from "./tenant";

/**
 * Notes live in Workers KV, one key per note, and every key starts with the
 * company and the owner:
 *
 *   org:<orgId>:user:<userId>:note:<noteId>
 *
 * Building the key from the request's verified context (never from tool input)
 * is what keeps one person's notes out of another person's list: a tool can
 * only ever look under the prefix of the caller.
 */

export interface NoteMetadata {
  title: string;
  preview: string;
  createdAt: string;
}

export interface Note extends NoteMetadata {
  id: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

/** The part of the Worker bindings the notes store needs. */
export type NotesEnv = Pick<Env, "NOTES">;

const PREVIEW_MAX = 80;

export class ForbiddenError extends Error {
  readonly code = "forbidden";

  constructor(message: string) {
    super(message);
    this.name = "ForbiddenError";
  }
}

function makePreview(body: string): string {
  return body.slice(0, PREVIEW_MAX);
}

function makeNoteId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
  return `${Date.now()}-${slug || "note"}`;
}

/** The KV prefix that holds only this user's notes in this company. */
export function notePrefix(ctx: Pick<UserContext, "orgId" | "userId">): string {
  return `org:${ctx.orgId}:user:${ctx.userId}:note:`;
}

/** The KV key for one note owned by this user. */
export function noteKey(ctx: Pick<UserContext, "orgId" | "userId">, noteId: string): string {
  return `${notePrefix(ctx)}${noteId}`;
}

export async function listNotes(env: NotesEnv, ctx: UserContext): Promise<Note[]> {
  const list = await env.NOTES.list({ prefix: notePrefix(ctx) });
  return (list.keys ?? []).map((key) => {
    const metadata = key.metadata as NoteMetadata | undefined;
    return {
      id: key.name.slice(notePrefix(ctx).length),
      title: metadata?.title ?? key.name,
      preview: metadata?.preview ?? "",
      createdAt: metadata?.createdAt ?? "",
    };
  });
}

export async function getNote(
  env: NotesEnv,
  ctx: UserContext,
  noteId: string,
): Promise<string | null> {
  return env.NOTES.get(noteKey(ctx, noteId));
}

export async function createNote(
  env: NotesEnv,
  ctx: UserContext,
  input: { title: string; body: string },
): Promise<Note> {
  const id = makeNoteId(input.title);
  const metadata: NoteMetadata = {
    title: input.title,
    preview: makePreview(input.body),
    createdAt: new Date().toISOString(),
  };
  await env.NOTES.put(noteKey(ctx, id), input.body, { metadata });
  return { id, ...metadata };
}

/**
 * Deletes one note. Members may only touch their own notes; admins may delete
 * any note in their company, so the key is looked up under the company prefix
 * instead of being built from the caller's user ID.
 */
export async function deleteNote(
  env: NotesEnv,
  ctx: UserContext,
  noteId: string,
): Promise<boolean> {
  if (ctx.role !== "admin") {
    const key = noteKey(ctx, noteId);
    const existing = await env.NOTES.get(key);
    if (existing === null) return false;
    await env.NOTES.delete(key);
    return true;
  }

  const companyList = await env.NOTES.list({ prefix: `org:${ctx.orgId}:` });
  const companyKey = (companyList.keys ?? []).find((key) =>
    key.name.endsWith(`:note:${noteId}`),
  );
  if (!companyKey) return false;
  await env.NOTES.delete(companyKey.name);
  return true;
}

/** Throws unless the caller is an admin of their company. */
export function assertAdmin(ctx: UserContext): void {
  if (ctx.role !== "admin") {
    throw new ForbiddenError(
      "Only an admin of this company may list its members. Ask an admin to change your role.",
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
