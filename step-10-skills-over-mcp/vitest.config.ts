import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type Plugin } from "vitest/config";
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

/**
 * Wrangler imports `**\/*.md` as text (see wrangler.jsonc), and the tests must
 * see the same string. Vite has no default loader for Markdown, so this turns
 * each skill file into a module whose default export is its contents.
 */
function markdownAsText(): Plugin {
  return {
    name: "markdown-as-text",
    enforce: "pre",
    load(id) {
      if (!id.endsWith(".md")) return undefined;
      return `export default ${JSON.stringify(readFileSync(id, "utf8"))};`;
    },
  };
}

export default defineConfig({
  plugins: [
    markdownAsText(),
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
