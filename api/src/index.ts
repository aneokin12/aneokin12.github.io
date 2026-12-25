import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { generateCode, hmacHex, ipBucket, normalizeCode, randomToken, readToken, safeEqual, sha256Hex, signToken } from "./crypto";
import type { OpenResult, PassKind, Purpose } from "./door";
import { parseSchedule } from "./time";

export { Door } from "./door";

type App = { Bindings: Cloudflare.Env; Variables: { caller: string } };
type Ctx = Context<App>;

const ADMIN_TTL = 15 * 60_000;
const CONTROL_TTL = 10 * 60_000;

const STATUS = {
  bad_request: 400, unauthorized: 401, invalid_code: 403, owner_only: 403, bot_check_failed: 403,
  not_found: 404, busy: 409, server_error: 500, press_failed: 502, device_failed: 502, door_offline: 503, unconfirmed: 504,
} as const;
const fail = (c: Ctx, error: keyof typeof STATUS) => c.json({ error }, STATUS[error]);
const door = (c: Ctx) => c.env.DOOR.getByName("main");
const reply = (c: Ctx, r: OpenResult) => (r === "opened" ? c.json({ result: "opened" }) : fail(c, r));

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}
const str = (v: unknown, max = 2048): string => (typeof v === "string" && v.length <= max ? v : "");
const cleanName = (v: unknown) => str(v, 200).replace(/\s+/g, " ").trim().slice(0, 40);

const app = new Hono<App>();

app.onError((err, c) => {
  console.error(err);
  return fail(c, "server_error");
});
app.notFound((c) => fail(c, "not_found"));

// ---- Device. Registered first so browser rules don't apply. ----

app.get("/device", async (c) => {
  const given = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  if (!c.env.DEVICE_SECRET || !(await safeEqual(given, c.env.DEVICE_SECRET))) return fail(c, "unauthorized");
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return fail(c, "bad_request");
  return door(c).fetch(c.req.raw);
});

// ---- Browser ----

app.use("*", async (c, next) =>
  cors({
    origin: c.env.ORIGIN,
    allowMethods: ["GET", "POST", "DELETE"],
    allowHeaders: ["content-type", "authorization"],
    maxAge: 86400,
  })(c, next));

// CORS only stops other sites reading replies. This stops them acting at all.
app.use("*", async (c, next) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== c.env.ORIGIN) return fail(c, "unauthorized");
  c.header("Cache-Control", "no-store");
  await next();
});
app.use("*", bodyLimit({ maxSize: 32 * 1024, onError: (c) => fail(c as Ctx, "bad_request") }));

app.get("/status", async (c) => c.json({ online: await door(c).online() }));

async function turnstileOk(c: Ctx, token: string): Promise<boolean> {
  if (!token) return false;
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      secret: c.env.TURNSTILE_SECRET, response: token, remoteip: c.req.header("CF-Connecting-IP"),
    }),
  });
  const r = await res.json<{ success?: boolean; hostname?: string }>().catch(() => null);
  // Cloudflare's test keys always report example.com, so skip the hostname check on localhost only.
  return r?.success === true && (c.env.RP_ID === "localhost" || r.hostname === c.env.RP_ID);
}

app.post("/guest/open", async (c) => {
  const b = await body(c);
  if (!(await turnstileOk(c, str(b.turnstileToken)))) return fail(c, "bot_check_failed");
  // A malformed code goes through the same path, so it counts as a failure like any other.
  const code = normalizeCode(str(b.code, 64));
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const [codeHash, ipHash] = await Promise.all([
    hmacHex(c.env.CODE_PEPPER, code.length === 8 ? code : "malformed"),
    hmacHex(c.env.CODE_PEPPER, `ip|${ipBucket(ip)}`),
  ]);
  return reply(c, await door(c).guestOpen(codeHash, ipHash));
});

app.post("/auth/options", async (c) => {
  const { purpose } = await body(c);
  if (purpose !== "unlock" && purpose !== "admin" && purpose !== "control") return fail(c, "bad_request");
  // No allowCredentials: the phone offers whichever passkey it has for this site.
  const options = await generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: "required", timeout: purpose === "control" ? 180_000 : 60_000 });
  const challengeId = await door(c).createChallenge(options.challenge, purpose);
  return c.json({ challengeId, options });
});

/** Checks a passkey response. Returns the resident ID, or null. */
async function verifyPasskey(c: Ctx, purpose: Purpose): Promise<string | null> {
  const b = await body(c);
  // Burn the challenge before looking at anything else.
  const challenge = await door(c).takeChallenge(str(b.challengeId, 64), purpose);
  const response = b.response as AuthenticationResponseJSON | undefined;
  if (!challenge || typeof response?.id !== "string") return null;
  const cred = await door(c).getCredential(response.id);
  if (!cred) return null;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: c.env.ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
      credential: { id: response.id, publicKey: new Uint8Array(cred.publicKey), counter: cred.counter },
    });
    if (!v.verified) return null;
    await door(c).setCounter(response.id, v.authenticationInfo.newCounter);
    return cred.residentId;
  } catch {
    return null;
  }
}

app.post("/resident/open", async (c) => {
  const id = await verifyPasskey(c, "unlock");
  return id ? reply(c, await door(c).residentOpen(id)) : fail(c, "unauthorized");
});

// ---- Registration ----

async function registrationKind(c: Ctx, token: string): Promise<"setup" | "invite"> {
  const setup = c.env.SETUP_TOKEN ?? "";
  return setup.length >= 32 && (await safeEqual(token, setup)) ? "setup" : "invite";
}

app.post("/register/options", async (c) => {
  const b = await body(c);
  const token = str(b.token, 256);
  const kind = await registrationKind(c, token);
  const hash = await sha256Hex(token);
  const reg = await door(c).checkRegistration(hash, kind);
  if (!token || !reg) return fail(c, "unauthorized");
  const name = reg.name ?? cleanName(b.name);
  if (!name) return fail(c, "bad_request");
  const residentId = crypto.randomUUID();
  const options = await generateRegistrationOptions({
    rpName: "Front door",
    rpID: c.env.RP_ID,
    userName: name,
    userDisplayName: name,
    userID: new TextEncoder().encode(residentId),
    timeout: 60_000,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const challengeId = await door(c).createChallenge(options.challenge, "register",
    JSON.stringify({ hash, kind, name, residentId }));
  return c.json({ challengeId, options });
});

app.post("/register/verify", async (c) => {
  const b = await body(c);
  const taken = await door(c).takeChallenge(str(b.challengeId, 64), "register");
  if (!taken?.context) return fail(c, "unauthorized");
  const context = JSON.parse(taken.context) as { hash: string; kind: "setup" | "invite"; name: string; residentId: string };
  if (!(await safeEqual(await sha256Hex(str(b.token, 256)), context.hash))) return fail(c, "unauthorized");
  try {
    const v = await verifyRegistrationResponse({
      response: b.response as RegistrationResponseJSON,
      expectedChallenge: taken.challenge,
      expectedOrigin: c.env.ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
    });
    if (!v.verified) return fail(c, "unauthorized");
    const { id, publicKey, counter, transports } = v.registrationInfo.credential;
    const ok = await door(c).completeRegistration({
      ...context, credential: { id, publicKey: new Uint8Array(publicKey), counter, transports: transports as string[] | undefined },
    });
    return ok ? c.json({ ok: true }) : fail(c, "unauthorized");
  } catch {
    return fail(c, "unauthorized");
  }
});

// ---- Admin ----

app.post("/admin/session", async (c) => {
  const id = await verifyPasskey(c, "admin");
  if (!id || !(await door(c).getResident(id))) return fail(c, "unauthorized");
  const expiresAt = Date.now() + ADMIN_TTL;
  return c.json({ token: await signToken(c.env.TOKEN_KEY, id, expiresAt, "admin"), expiresAt });
});

app.use("/admin/*", async (c, next) => {
  const token = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  const caller = await readToken(c.env.TOKEN_KEY, token, Date.now(), "admin");
  // The Durable Object checks again on each call. This keeps a removed resident out of validation too.
  if (!caller || !(await door(c).getResident(caller))) return fail(c, "unauthorized");
  c.set("caller", caller);
  await next();
});

app.get("/admin/state", async (c) => {
  const state = await door(c).adminState(c.get("caller"));
  return state ? c.json(state) : fail(c, "unauthorized");
});

const KINDS: PassKind[] = ["hour", "tonight", "week", "weekly"];

app.post("/admin/passes", async (c) => {
  const b = await body(c);
  const label = cleanName(b.label);
  const kind = b.kind as PassKind;
  const maxUses = b.maxUses as number | null;
  const schedule = kind === "weekly" ? parseSchedule(b.schedule) : null;
  const usesOk = maxUses === null || (Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 1000);
  if (!label || !KINDS.includes(kind) || !usesOk || (kind === "weekly" && !schedule)) return fail(c, "bad_request");
  for (;;) {
    const code = generateCode();
    const made = await door(c).createPass(c.get("caller"), {
      label, kind, maxUses, schedule, codeHash: await hmacHex(c.env.CODE_PEPPER, code), tail: code.slice(4),
    });
    if (made === "taken") continue;
    return made ? c.json({ id: made.id, code }) : fail(c, "unauthorized");
  }
});

app.delete("/admin/passes/:id", async (c) =>
  (await door(c).revokePass(c.get("caller"), c.req.param("id"))) ? c.json({ ok: true }) : fail(c, "unauthorized"));

app.post("/admin/invites", async (c) => {
  const name = cleanName((await body(c)).name);
  if (!name) return fail(c, "bad_request");
  const inviteToken = randomToken();
  const made = await door(c).createInvite(c.get("caller"), name, await sha256Hex(inviteToken));
  return made ? c.json({ inviteToken, expiresAt: made.expiresAt }) : fail(c, "unauthorized");
});

app.delete("/admin/residents/:id", async (c) => {
  const r = await door(c).removeResident(c.get("caller"), c.req.param("id"));
  if (r === "ok") return c.json({ ok: true });
  return fail(c, r === "self" ? "bad_request" : "unauthorized");
});

// ---- Control page. Its own Face ID prompt and session, and only for the owner. ----

app.post("/control/session", async (c) => {
  const id = await verifyPasskey(c, "control");
  const who = id && (await door(c).getResident(id));
  if (!who) return fail(c, "unauthorized");
  if (who.role !== "owner") return fail(c, "owner_only");
  const expiresAt = Date.now() + CONTROL_TTL;
  return c.json({ token: await signToken(c.env.TOKEN_KEY, who.id, expiresAt, "control"), expiresAt });
});

app.use("/control/*", async (c, next) => {
  const token = (c.req.header("Authorization") ?? "").replace(/^Bearer /, "");
  const caller = await readToken(c.env.TOKEN_KEY, token, Date.now(), "control");
  if (!caller || (await door(c).getResident(caller))?.role !== "owner") return fail(c, "unauthorized");
  c.set("caller", caller);
  await next();
});

app.get("/control/state", async (c) => {
  const state = await door(c).controlState(c.get("caller"));
  return state ? c.json(state) : fail(c, "unauthorized");
});

app.post("/control/guests", async (c) => {
  const { paused } = await body(c);
  if (typeof paused !== "boolean") return fail(c, "bad_request");
  return (await door(c).setGuestsPaused(c.get("caller"), paused)) ? c.json({ ok: true }) : fail(c, "unauthorized");
});

/** Rebuilds a command from known fields only, or returns null. The firmware checks these limits too. */
function parseCommand(b: Record<string, unknown>): { c: string; [k: string]: string } | null {
  switch (b.c) {
    case "info": case "wifi_scan": case "bot_scan": case "identify": case "restart":
      return { c: b.c };
    case "wifi": {
      const ssid = str(b.ssid, 32), password = str(b.password, 63);
      const bytes = new TextEncoder().encode(ssid).length;
      if (bytes < 1 || bytes > 32 || typeof b.password !== "string" || password !== b.password) return null;
      return password === "" || password.length >= 8 ? { c: "wifi", ssid, password } : null;
    }
    case "bot": {
      const mac = str(b.mac, 17).toLowerCase();
      if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return null;
      if (b.password === undefined) return { c: "bot", mac }; // keeps the password it has
      return typeof b.password === "string" && /^[\x20-\x7e]{0,20}$/.test(b.password) ? { c: "bot", mac, password: b.password } : null;
    }
    default: return null;
  }
}

app.post("/control/command", async (c) => {
  const cmd = parseCommand(await body(c));
  if (!cmd) return fail(c, "bad_request");
  const r = await door(c).command(c.get("caller"), cmd.c, JSON.stringify(cmd));
  if (r.ok) return c.json({ ok: true, data: JSON.parse(r.data) });
  return c.json({ error: r.error, detail: r.detail }, STATUS[r.error]);
});

export default app;
