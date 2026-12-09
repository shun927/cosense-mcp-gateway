import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": resolve(import.meta.dirname, "test/stubs/cloudflare-workers.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    server: {
      deps: {
        inline: [/@cloudflare\/workers-oauth-provider/, /^agents/],
      },
    },
  },
});
