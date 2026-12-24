import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          RP_ID: "aneokin12.github.io",
          ORIGIN: "https://aneokin12.github.io",
          DEVICE_SECRET: "test-device-secret",
          CMD_HMAC_KEY: "test-key",
          CODE_PEPPER: "test-pepper",
          TOKEN_KEY: "test-token-key",
          SETUP_TOKEN: "test-setup-token-0123456789abcdef0123",
          TURNSTILE_SECRET: "test-turnstile",
        },
      },
    }),
  ],
});
