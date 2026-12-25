const enc = new TextEncoder();

export const toHex = (buf: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

/** Lowercase hex HMAC-SHA256. The key is the raw UTF-8 bytes of the string, not hex-decoded. */
export async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

export const sha256Hex = async (s: string) => toHex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** Constant-time compare. Hashing first also hides the length. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));

export const randomToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

/** What a session may be used for. A guest-pass session can't reach the control page. */
export type Scope = "admin" | "control";

export async function signToken(key: string, sub: string, exp: number, scope: Scope): Promise<string> {
  const body = b64url(JSON.stringify({ sub, exp, scope }));
  return `${body}.${await hmacHex(key, body)}`;
}

/** Returns the resident ID, or null if the token is forged, expired, or for something else. */
export async function readToken(key: string, token: string, now: number, scope: Scope): Promise<string | null> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  if (!(await safeEqual(sig, await hmacHex(key, body)))) return null;
  const t = JSON.parse(unb64url(body)) as { sub: string; exp: number; scope: string };
  return t.exp > now && t.scope === scope ? t.sub : null;
}

// No I, L, O, 0 or 1, so codes survive being read aloud.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generateCode(): string {
  let code = "";
  while (code.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // 248 = 31 * 8. Bytes above it would favor the first few letters.
      if (b < 248 && code.length < 8) code += ALPHABET[b % 31];
    }
  }
  return code;
}

export const normalizeCode = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** An IPv6 customer usually controls a whole /64, so count that as one visitor. */
export function ipBucket(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
