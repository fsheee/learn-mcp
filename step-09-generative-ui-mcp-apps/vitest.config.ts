import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import dotenv from "dotenv";

dotenv.config({ path: ".dev.vars" });

if (
  process.env.DATABASE_URL &&
  !process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
) {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    process.env.DATABASE_URL;
}

if (
  process.env.ENTERPRISE_DATABASE_URL &&
  !process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE
) {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    process.env.ENTERPRISE_DATABASE_URL;
}

// The Workers test runtime insists on a connection string for every Hyperdrive
// binding even when a test never connects. The offline suite uses in-memory
// fakes, so a placeholder keeps `npm test` working before a learner has a
// database; a real DATABASE_URL in .dev.vars still wins.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgres://postgres:postgres@localhost:5432/postgres";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgres://postgres:postgres@localhost:5432/postgres";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
