import { env, reset, runInDurableObject, SELF } from "cloudflare:test";
import { vi } from "vitest";
import type { Door } from "../src/door";
import { hmacHex } from "../src/crypto";

export const ORIGIN = "https://aneokin12.github.io";
export const RP_ID = "aneokin12.github.io";
const API = "https://door-api.test";
const enc = new TextEncoder();

export const door = () => env.DOOR.getByName("main") as unknown as DurableObjectStub<Door>;
export const inDoor = <R>(fn: (d: Door, s: DurableObjectState) => R | Promise<R>) => runInDurableObject(door(), fn);
export const setClock = (ms: number) => inDoor((d) => { d.now = () => ms; });

/** Fresh storage, and Turnstile that accepts the token "human". */
export async function freshStart() {
  await reset();
  vi.restoreAllMocks();
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).includes("/turnstile/")) {
      const { response } = JSON.parse(String(init?.body)) as { response: string };
      return Response.json({ success: response !== "robot", hostname: response === "elsewhere" ? "evil.example" : RP_ID });
    }
    return real(input, init);
  });
}

export async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await SELF.fetch(API + path, {
    method,
    headers: { Origin: ORIGIN, "content-type": "application/json", "CF-Connecting-IP": "203.0.113.1", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: (text ? JSON.parse(text) : null) as any };
}
export const post = (path: string, body: unknown, headers?: Record<string, string>) => call("POST", path, body, headers);
export const guestOpen = (code: string, ip = "203.0.113.1", turnstileToken = "human") =>
  post("/guest/open", { code, turnstileToken }, { "CF-Connecting-IP": ip });

type Mode = "ok" | "fail" | "silent";
/** Speaks the device protocol and checks each command's signature like the firmware does. */
export async function connectDevice(mode: Mode = "ok") {
  const res = await SELF.fetch(API + "/device", { headers: { Upgrade: "websocket", Authorization: "Bearer test-device-secret" } });
  const ws = res.webSocket!;
  ws.accept();
  const device = { ws, mode, opens: [] as { id: string; exp: number; mac: string }[], closed: 0,
    commands: [] as Record<string, string>[], reply: { ok: true } as Record<string, unknown>,
    send: (o: unknown) => ws.send(JSON.stringify(o)) };
  ws.addEventListener("close", (e) => { device.closed = e.code; });
  const handle = async (e: MessageEvent) => {
    const m = JSON.parse(e.data as string);
    if (m.t === "cmd" && m.mac === (await hmacHex("test-key", `cmd|${m.id}|${m.exp}|${m.body}`))) {
      device.commands.push(JSON.parse(m.body));
      if (device.mode !== "silent") device.send({ t: "reply", id: m.id, ...device.reply });
      return;
    }
    if (m.t !== "open" || m.mac !== (await hmacHex("test-key", `open|${m.id}|${m.exp}`))) return;
    device.opens.push(m);
    if (device.mode === "ok") device.send({ t: "result", id: m.id, ok: true });
    if (device.mode === "fail") device.send({ t: "result", id: m.id, ok: false, err: "ble_connect" });
  };
  ws.addEventListener("message", (e) => { void handle(e); });
  return device;
}

// ---- A software passkey ----

const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const sha = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));

function derInt(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.slice(i);
  const body = v[0]! & 0x80 ? cat([0], v) : v;
  return cat([2, body.length], body);
}

export async function makePasskey() {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const credId = crypto.getRandomValues(new Uint8Array(32));
  // COSE key: {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
  const cose = cat([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32], raw.slice(1, 33), [0x22, 0x58, 32], raw.slice(33, 65));
  const clientData = (type: string, challenge: string, origin: string) =>
    enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    id: b64u(credId),
    async register(options: any, origin = ORIGIN) {
      const authData = cat(await sha(enc.encode(options.rp.id)), [0x45], [0, 0, 0, 0], new Uint8Array(16), [0, 32], credId, cose);
      const text = (s: string) => cat([0x60 + s.length], enc.encode(s));
      const attestation = cat([0xa3], text("fmt"), text("none"), text("attStmt"), [0xa0], text("authData"), [0x58, authData.length], authData);
      return {
        id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {},
        response: {
          clientDataJSON: b64u(clientData("webauthn.create", options.challenge, origin)),
          attestationObject: b64u(attestation), transports: ["internal"],
        },
      };
    },
    /** flags 0x05 = present and verified, 0x01 = present only. The counter stays 0, like iCloud passkeys. */
    async sign(options: any, { origin = ORIGIN, flags = 0x05 } = {}) {
      const authData = cat(await sha(enc.encode(options.rpId)), [flags], [0, 0, 0, 0]);
      const cd = clientData("webauthn.get", options.challenge, origin);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, cat(authData, await sha(cd))));
      const [r, s] = [derInt(sig.slice(0, 32)), derInt(sig.slice(32))];
      return {
        id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {},
        response: {
          clientDataJSON: b64u(cd), authenticatorData: b64u(authData),
          signature: b64u(cat([0x30, r.length + s.length], r, s)),
        },
      };
    },
  };
}
export type Passkey = Awaited<ReturnType<typeof makePasskey>>;

export const SETUP = "test-setup-token-0123456789abcdef0123";

export async function register(token: string, name?: string) {
  const key = await makePasskey();
  const o = await post("/register/options", { token, name });
  if (o.status !== 200) return { key, status: o.status };
  const v = await post("/register/verify", { token, challengeId: o.json.challengeId, response: await key.register(o.json.options) });
  return { key, status: v.status };
}

export async function passkeyCall(key: Passkey, purpose: "unlock" | "admin" | "control", path: string, opts = {}) {
  const o = await post("/auth/options", { purpose });
  return post(path, { challengeId: o.json.challengeId, response: await key.sign(o.json.options, opts) });
}
export const unlock = (key: Passkey) => passkeyCall(key, "unlock", "/resident/open");

export async function signIn(key: Passkey) {
  const r = await passkeyCall(key, "admin", "/admin/session");
  return { Authorization: `Bearer ${r.json.token}` };
}
export async function controlSession(key: Passkey) {
  const r = await passkeyCall(key, "control", "/control/session");
  return { status: r.status, auth: { Authorization: `Bearer ${r.json.token}` } };
}
export async function owner() {
  const { key } = await register(SETUP, "Owner");
  return { key, auth: await signIn(key) };
}
export async function makePass(auth: Record<string, string>, p: Record<string, unknown> = {}) {
  const r = await post("/admin/passes", { label: "Test", kind: "hour", maxUses: 1, ...p }, auth);
  return r.json as { id: string; code: string };
}
