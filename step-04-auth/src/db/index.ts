import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export type { D1Database } from "drizzle-orm/d1";

/**
 * Creates a Drizzle database instance connected to a Cloudflare D1 database.
 * Used for Better Auth and membership/organization queries.
 */
export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}
