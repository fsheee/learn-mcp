import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ForbiddenError,
  assertAdmin,
  createNote,
  deleteNote,
  getNote,
  listCompanyMembers,
  listNotes,
  noteKey,
} from "./notes";
import type { UserContext } from "./tenant";

// Each test uses its own company IDs so keys from one test can never be seen
// by another, even if the KV namespace is reused between tests.
function user(orgId: string, userId: string, role: "member" | "admin" = "member"): UserContext {
  return { orgId, userId, role, email: `${userId}@example.com`, name: userId };
}

describe("per-user notes", () => {
  it("scopes every key to the company and owner", () => {
    expect(noteKey(user("org_1", "alice"), "note_1")).toBe(
      "org:org_1:user:alice:note:note_1",
    );
    expect(noteKey(user("org_2", "alice"), "note_1")).not.toBe(
      noteKey(user("org_1", "alice"), "note_1"),
    );
  });

  it("one user cannot read another user's note", async () => {
    const alice = user("org_isolation", "alice");
    const bob = user("org_isolation", "bob");

    const note = await createNote(env, alice, {
      title: "Pricing for Acme",
      body: "Acme wants 12% off the first order.",
    });

    expect(await getNote(env, alice, note.id)).toContain("12% off");
    expect(await getNote(env, bob, note.id)).toBeNull();
  });

  it("one user's list never contains another user's notes", async () => {
    const alice = user("org_lists", "alice");
    const bob = user("org_lists", "bob");

    const aliceNote = await createNote(env, alice, { title: "Alice note", body: "secret" });
    await createNote(env, bob, { title: "Bob note", body: "also secret" });

    const bobList = await listNotes(env, bob);
    expect(bobList.map((n) => n.id)).not.toContain(aliceNote.id);
    expect(bobList.map((n) => n.title)).toEqual(["Bob note"]);
  });

  it("one user cannot delete another user's note", async () => {
    const alice = user("org_delete", "alice");
    const bob = user("org_delete", "bob");

    const note = await createNote(env, alice, { title: "Keep me", body: "still here" });

    expect(await deleteNote(env, bob, note.id)).toBe(false);
    expect(await getNote(env, alice, note.id)).not.toBeNull();
  });
});

describe("admin delete across the company boundary", () => {
  it("lets an admin delete a member's note in the same company", async () => {
    const alice = user("org_admin_delete", "alice");
    const boss = user("org_admin_delete", "boss", "admin");

    const note = await createNote(env, alice, { title: "Old draft", body: "remove me" });

    expect(await deleteNote(env, boss, note.id)).toBe(true);
    expect(await getNote(env, alice, note.id)).toBeNull();
  });

  it("does not let an admin delete a note in another company", async () => {
    const alice = user("org_admin_home_other", "alice");
    const boss = user("org_admin_home", "boss", "admin");

    const note = await createNote(env, alice, {
      title: "Other company's note",
      body: "must survive",
    });

    expect(await deleteNote(env, boss, note.id)).toBe(false);
    expect(await getNote(env, alice, note.id)).not.toBeNull();
  });
});

describe("admin-only tool", () => {
  it("allows an admin through the guard", () => {
    expect(() => assertAdmin(user("org_admin", "boss", "admin"))).not.toThrow();
  });

  it("rejects a member with a 403-style error", async () => {
    const member = user("org_admin", "member");
    expect(() => assertAdmin(member)).toThrow(ForbiddenError);
    await expect(listCompanyMembers(env, member)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
