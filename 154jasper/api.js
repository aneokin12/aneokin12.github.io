import { API_URL } from "./config.js";

export class ApiError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

// In memory only. Other pages on this site share its storage, so the token never goes there.
let session = null;
let controlSession = null; // separate Face ID prompt, owner only
export const signedIn = () => session !== null && session.expiresAt > Date.now();
export const signOut = () => { session = null; };

async function request(method, path, body, timeout = 25000) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  const auth = path.startsWith("/admin/") ? session : path.startsWith("/control/") ? controlSession : null;
  if (auth) headers.authorization = `Bearer ${auth.token}`;
  let res, data;
  try {
    res = await fetch(API_URL + path, {
      method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    data = await res.json();
  } catch {
    throw new ApiError("network");
  }
  if (!res.ok) throw new ApiError(data?.error ?? "server_error", data?.detail);
  return data;
}

/** Runs the Face ID prompt and returns what the API needs to check it. */
async function passkey(purpose) {
  const { startAuthentication, browserSupportsWebAuthn } = window.SimpleWebAuthnBrowser;
  if (!browserSupportsWebAuthn()) throw new ApiError("no_passkey_support");
  const { challengeId, options } = await request("POST", "/auth/options", { purpose });
  try {
    return { challengeId, response: await startAuthentication({ optionsJSON: options }) };
  } catch {
    throw new ApiError("passkey_cancelled"); // browsers don't say whether it was cancelled or missing
  }
}

export const status = () => request("GET", "/status", undefined, 8000);
export const guestOpen = (code, turnstileToken) => request("POST", "/guest/open", { code, turnstileToken });

export async function residentOpen(onVerified) {
  const proof = await passkey("unlock");
  onVerified();
  return request("POST", "/resident/open", proof);
}

export async function signIn() {
  session = await request("POST", "/admin/session", await passkey("admin"));
}

export async function register(token, name) {
  const { startRegistration, browserSupportsWebAuthn } = window.SimpleWebAuthnBrowser;
  if (!browserSupportsWebAuthn()) throw new ApiError("no_passkey_support");
  const { challengeId, options } = await request("POST", "/register/options", { token, name });
  let response;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch {
    throw new ApiError("passkey_cancelled");
  }
  return request("POST", "/register/verify", { token, challengeId, response });
}

export async function signInToControl() {
  controlSession = await request("POST", "/control/session", await passkey("control"));
}
export const controlSignedIn = () => controlSession !== null && controlSession.expiresAt > Date.now();
export const signOutOfControl = () => { controlSession = null; };

export const control = {
  state: () => request("GET", "/control/state"),
  command: async (cmd) => (await request("POST", "/control/command", cmd, 30000)).data,
  pauseGuests: (paused) => request("POST", "/control/guests", { paused }),
};

export const admin = {
  state: () => request("GET", "/admin/state"),
  createPass: (pass) => request("POST", "/admin/passes", pass),
  revokePass: (id) => request("DELETE", `/admin/passes/${encodeURIComponent(id)}`),
  invite: (name) => request("POST", "/admin/invites", { name }),
  remove: (id) => request("DELETE", `/admin/residents/${encodeURIComponent(id)}`),
};
