// Secrets aren't in wrangler.jsonc, so declare them here.
declare namespace Cloudflare {
  interface Env {
    DEVICE_SECRET: string;
    CMD_HMAC_KEY: string;
    CODE_PEPPER: string;
    TOKEN_KEY: string;
    SETUP_TOKEN: string;
    TURNSTILE_SECRET: string;
  }
}
