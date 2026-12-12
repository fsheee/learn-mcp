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

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Unit tests and CI run offline: no Cloudflare login and no remote bindings.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Tests use a deterministic embedder, so they never call Workers AI.
          // Production and the measured eval leave this unset and use bge-m3.
          USE_TEST_EMBEDDER: "true",
        },
      },
    }),
  ],
});
