import { drizzle } from "drizzle-orm/d1";
import type { AnyD1Database } from "drizzle-orm/d1";
import * as schema from "./schema";

/**
 * Creates a Drizzle database instance connected to the D1 database.
 * Used for Better Auth's own data and for membership/company lookups.
 */
export function createDb(d1: AnyD1Database) {
  return drizzle(d1, { schema });
}
