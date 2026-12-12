import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import worker from "./wrangler.json";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: worker.main,
      miniflare: {
        compatibilityDate: worker.compatibility_date,
        compatibilityFlags: worker.compatibility_flags,
        kvNamespaces: ["ENRICHMENT_CACHE"],
        bindings: { ...worker.vars, SHOPIFY_STORE_DOMAIN: "" },
      },
    }),
  ],
  test: { include: ["test/index.test.ts", "test/enrichment-budget.test.ts"], testTimeout: 60000 },
});

