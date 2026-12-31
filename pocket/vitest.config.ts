import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["test/node/**/*.spec.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                PASSWORD_PEPPER: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8",
                SESSION_HMAC_KEY: "YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8",
                SETUP_TOKEN_HASH: "HZYAzRqymAVzDuOlP_WRf8SVQimYG1j547UlGGpS4P4",
                BUNRI_R2_STREAM_PROBE: process.env.BUNRI_R2_STREAM_PROBE ?? "0",
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: ["test/worker/**/*.spec.ts"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
