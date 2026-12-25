// Run this on your own computer, in your own terminal. It handles secrets.
//
//   npm run configure                 first setup, or replace every secret
//   npm run configure -- setup-link   new owner link only, for when every passkey is lost
//
// It makes the secrets, deploys the Worker with them, writes firmware/include/secrets.h,
// and puts the public values in 154jasper/. Secrets are never printed, apart from the
// one-time owner link at the end.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const SECRETS_H = at("firmware/include/secrets.h");
const PAGE = "https://aneokin12.github.io/154jasper/";
const secret = () => randomBytes(32).toString("hex");

let hidden = false;
const rl = createInterface({
  input: process.stdin,
  output: new Writable({ write(chunk, _enc, done) { if (!hidden) process.stdout.write(chunk); done(); } }),
  terminal: process.stdin.isTTY,
});
const lines = rl[Symbol.asyncIterator]();
async function ask(question, { hide = false, check = (v) => v !== "" } = {}) {
  for (;;) {
    process.stdout.write(question);
    hidden = hide;
    const { value, done } = await lines.next();
    hidden = false;
    if (hide) process.stdout.write("\n");
    if (done) { console.log("\nStopped."); process.exit(1); }
    const v = hide ? value : value.trim();
    if (check(v)) return v;
    console.log("  That doesn't look right. Try again.");
  }
}

/** Deploys with these secrets and returns the Worker's hostname. */
async function deploy(secrets) {
  const dir = await mkdtemp(join(tmpdir(), "door-")); // readable only by you
  try {
    const file = join(dir, "secrets.json");
    await writeFile(file, JSON.stringify(secrets), { mode: 0o600 });
    const out = await new Promise((resolve, reject) => {
      const p = spawn("npx", ["wrangler", "deploy", "--secrets-file", file], {
        cwd: at("api"), stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32",
      });
      let text = "";
      p.stdout.on("data", (d) => { text += d; process.stdout.write(d); });
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve(text) : reject(new Error("Deploy failed. Nothing local was changed."))));
    });
    const host = out.match(/https:\/\/(door-api\.[a-z0-9-]+\.workers\.dev)/)?.[1];
    if (!host) throw new Error("Deployed, but couldn't find the Worker's address in the output above.");
    return host;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function replaceIn(path, pattern, text) {
  const old = await readFile(at(path), "utf8");
  if (!pattern.test(old)) throw new Error(`Couldn't find ${pattern} in ${path}`);
  await writeFile(at(path), old.replace(pattern, () => text));
}

async function main() {
  const setupToken = secret();
  const link = `${PAGE}#setup=${setupToken}`;

  if (process.argv[2] === "setup-link") {
    await deploy({ SETUP_TOKEN: setupToken });
    console.log(`\nOpen this on your phone. It works once:\n\n  ${link}\n`);
    return;
  }

  if (existsSync(SECRETS_H)) {
    console.log("You've run this before. Running it again replaces every secret: existing guest");
    console.log("codes stop working, and the Atom has to be flashed again. Passkeys keep working.");
    if ((await ask("Continue? (yes/no) ")) !== "yes") return;
  }

  console.log("\nTurnstile keys, from dash.cloudflare.com > Turnstile (see SETUP.md):");
  const siteKey = await ask("  Site key: ", { check: (v) => /^0x[\w-]{10,}$/.test(v) });
  const turnstile = await ask("  Secret key (hidden): ", { hide: true, check: (v) => /^0x[\w-]{20,}$/.test(v.trim()) });
  console.log("\nWi-Fi for the Atom. It only works on 2.4 GHz.");
  const ssid = await ask("  Network name: ");
  const wifi = await ask("  Password (hidden, empty for an open network): ", { hide: true, check: () => true });

  const deviceSecret = secret();
  const cmdKey = secret();
  console.log("\nDeploying the Worker...\n");
  const host = await deploy({
    DEVICE_SECRET: deviceSecret, CMD_HMAC_KEY: cmdKey, CODE_PEPPER: secret(), TOKEN_KEY: secret(),
    SETUP_TOKEN: setupToken, TURNSTILE_SECRET: turnstile.trim(),
  });

  const old = existsSync(SECRETS_H) ? await readFile(SECRETS_H, "utf8") : "";
  const botPassword = old.match(/BOT_PASSWORD (".*")/)?.[1] ?? '""';
  await writeFile(SECRETS_H, `// Written by npm run configure. Gitignored: never commit this file.
#pragma once

#define WIFI_SSID ${JSON.stringify(ssid)}
#define WIFI_PASSWORD ${JSON.stringify(wifi)}
#define API_HOST "${host}"
#define DEVICE_SECRET "${deviceSecret}"
#define CMD_HMAC_KEY "${cmdKey}"
#define BOT_PASSWORD ${botPassword}
`, { mode: 0o600 });
  await replaceIn("154jasper/config.js", /API_URL = ".*"/, `API_URL = "https://${host}"`);
  await replaceIn("154jasper/config.js", /TURNSTILE_SITE_KEY = ".*"/, `TURNSTILE_SITE_KEY = "${siteKey}"`);
  await replaceIn("154jasper/index.html", /connect-src [^;]+;/, `connect-src 'self' https://${host};`);

  console.log(`
Done. Next:
  1. Flash the Atom:      cd ../firmware && pio run -t upload
  2. Commit and push the changes in 154jasper/ (they're public values).
  3. Once the page is live, open this on your phone. It works once, and it makes
     whoever opens it the owner, so don't share it:

  ${link}
`);
}

main().then(() => process.exit(0), (err) => { console.error(`\n${err.message}`); process.exit(1); });
