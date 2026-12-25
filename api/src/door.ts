import { DurableObject } from "cloudflare:workers";
import { hmacHex } from "./crypto";
import { endOfLocalDay, inSchedule, type Schedule } from "./time";

export type OpenResult =
  | "opened" | "invalid_code" | "unauthorized" | "door_offline" | "busy" | "press_failed" | "unconfirmed";
export type Purpose = "unlock" | "admin" | "control" | "register";
export type PassKind = "hour" | "tonight" | "week" | "weekly";
export type Role = "owner" | "resident";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const IP_LIMIT = { failures: 5, window: 10 * MINUTE };
const GLOBAL_LIMIT = { failures: 20, window: HOUR };
const CHALLENGE_TTL = MINUTE;
const CONTROL_CHALLENGE_TTL = 3 * MINUTE; // on a computer, Face ID means scanning a QR code first
const INVITE_TTL = DAY;
const AUDIT_TTL = 90 * DAY;
const DEVICE_STALE = 75_000; // the device pings every 30 s
const COMMAND_TTL = 10; // seconds the device has to start the press
const DEVICE_ERRORS = ["ble_connect", "ble_write", "ble_status", "busy"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS residents (id TEXT PRIMARY KEY, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','resident')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, resident_id TEXT NOT NULL REFERENCES residents(id),
  public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL,
  purpose TEXT NOT NULL, context TEXT, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS registration_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL,
  name TEXT, created_by TEXT, expires_at INTEGER, used_at INTEGER);
CREATE TABLE IF NOT EXISTS passes (id TEXT PRIMARY KEY, label TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE,
  tail TEXT NOT NULL, starts_at INTEGER NOT NULL, expires_at INTEGER, schedule TEXT,
  max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS attempts (ip_hash TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS attempts_at ON attempts (at);
CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
  actor TEXT, pass_id TEXT, result TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

type PassRow = {
  id: string; label: string; tail: string; starts_at: number; expires_at: number | null; schedule: string | null;
  max_uses: number | null; uses: number; created_by: string; created_at: number; revoked_at: number | null;
};
type ResidentRow = { id: string; name: string; role: Role; created_at: number };
export type CommandResult = { ok: true; data: string } | { ok: false; error: "unauthorized" | "door_offline" | "busy" | "unconfirmed" | "device_failed"; detail?: string };
type DeviceReply = { ok: boolean; err?: string; data?: unknown };
type DeviceState = { info?: Record<string, unknown>; infoAt?: number; connectedAt?: number; disconnectedAt?: number };
type Audit = { kind: string; actor?: string; passId?: string; result?: string; detail?: string };

/**
 * The one door. Holds the ESP32's socket and every piece of state.
 *
 * SQLite calls here are synchronous, so any block without an `await` is atomic.
 * That's what stops two people racing a one-use code from both getting in.
 */
export class Door extends DurableObject<Cloudflare.Env> {
  // Overridden in tests.
  now = () => Date.now();
  resultTimeout = 15_000;
  commandTimeout = 20_000; // a Wi-Fi or Bluetooth scan takes most of 10 s

  // Safe to keep in memory: the HTTP request waiting on it keeps the object awake.
  private pending: { id: string; settle: (r: { ok: boolean; err?: string }) => void } | null = null;
  private opening = false;
  private replies = new Map<string, (r: DeviceReply) => void>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA);
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + HOUR);
    });
  }

  private get sql() { return this.ctx.storage.sql; }

  private one<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T | undefined {
    return this.sql.exec<T>(query, ...args).toArray()[0];
  }

  private audit(a: Audit, id: string = crypto.randomUUID()) {
    this.sql.exec("INSERT INTO audit (id, at, kind, actor, pass_id, result, detail) VALUES (?,?,?,?,?,?,?)",
      id, this.now(), a.kind, a.actor ?? null, a.passId ?? null, a.result ?? null, a.detail ?? null);
  }

  async alarm() {
    const now = this.now();
    this.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM attempts WHERE at <= ?", now - GLOBAL_LIMIT.window);
    this.sql.exec("DELETE FROM audit WHERE at <= ?", now - AUDIT_TTL);
    // Used setup tokens stay forever, because their hash is what makes them single-use.
    this.sql.exec("DELETE FROM registration_tokens WHERE kind = 'invite' AND expires_at <= ?", now);
    await this.ctx.storage.setAlarm(Date.now() + HOUR);
  }

  // ---- Device socket ----

  /** WebSocket upgrade. The Worker has already checked DEVICE_SECRET. */
  async fetch(_req: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    const old = this.ctx.getWebSockets("device").filter((ws) => ws.readyState === WebSocket.OPEN);
    this.ctx.acceptWebSocket(server, ["device"]);
    const connectedAt = Date.now();
    server.serializeAttachment({ connectedAt });
    this.saveDevice({ connectedAt });
    for (const ws of old) ws.close(4000, "replaced");
    if (old.length) this.audit({ kind: "device_replaced" });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > 4096) return;
    let m: { t?: unknown; id?: unknown; ok?: unknown; err?: unknown; data?: unknown };
    try { m = JSON.parse(raw); } catch { return; }
    if (m?.t === "info") return this.saveInfo(m.data);
    if (m?.t === "reply" && typeof m.id === "string") {
      this.replies.get(m.id)?.({ ok: m.ok === true, err: typeof m.err === "string" ? m.err.slice(0, 40) : undefined, data: m.data });
      return;
    }
    if (m?.t !== "result" || typeof m.id !== "string" || typeof m.ok !== "boolean") return;
    const err = DEVICE_ERRORS.includes(m.err as string) ? (m.err as string) : undefined;
    if (this.pending?.id === m.id) {
      this.pending.settle({ ok: m.ok, err });
    } else {
      // Too late for the person waiting, but the log can still say what happened.
      this.sql.exec("UPDATE audit SET result = ?, detail = ? WHERE id = ? AND result = 'unconfirmed'",
        m.ok ? "opened" : "press_failed", err ?? "late", m.id);
    }
  }

  webSocketClose(ws: WebSocket, code: number) {
    if (code !== 4000) this.saveDevice({ disconnectedAt: Date.now() }); // 4000 = replaced, so still online
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
  }

  webSocketError() { /* a dead socket simply stops counting as online */ }

  private liveDevice(): WebSocket | null {
    let best: WebSocket | null = null;
    let bestAt = 0;
    for (const ws of this.ctx.getWebSockets("device")) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const { connectedAt } = ws.deserializeAttachment() as { connectedAt: number };
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? connectedAt;
      if (Date.now() - lastPing < DEVICE_STALE && connectedAt >= bestAt) { best = ws; bestAt = connectedAt; }
    }
    return best;
  }

  online(): boolean { return this.liveDevice() !== null; }

  // ---- Control page. Owner only, and checked again on every call. ----

  private setting<T>(key: string): T | undefined {
    const row = this.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
    return row && (JSON.parse(row.value) as T);
  }
  private saveSetting(key: string, value: unknown) {
    this.sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key, JSON.stringify(value));
  }
  private saveDevice(change: DeviceState) {
    this.saveSetting("device", { ...this.setting<DeviceState>("device"), ...change });
  }
  private saveInfo(info: unknown) {
    if (typeof info === "object" && info !== null && !Array.isArray(info)) {
      this.saveDevice({ info: info as Record<string, unknown>, infoAt: Date.now() });
    }
  }
  private guestsPaused(): boolean { return this.setting<boolean>("guestsPaused") ?? false; }

  controlState(callerId: string) {
    const me = this.resident(callerId);
    if (me?.role !== "owner") return null;
    const { info = null, infoAt = null, connectedAt = null, disconnectedAt } = this.setting<DeviceState>("device") ?? {};
    const online = this.online();
    // A device that loses power never says goodbye, so its last ping may be the best clue.
    const pings = this.ctx.getWebSockets("device").map((ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
    const lastSeenAt = online ? Date.now() : Math.max(disconnectedAt ?? 0, connectedAt ?? 0, infoAt ?? 0, ...pings) || null;
    return { me: { name: me.name }, online, connectedAt, lastSeenAt, info, infoAt, guestsPaused: this.guestsPaused() };
  }

  setGuestsPaused(callerId: string, paused: boolean): boolean {
    const me = this.resident(callerId);
    if (me?.role !== "owner") return false;
    if (paused !== this.guestsPaused()) {
      this.saveSetting("guestsPaused", paused);
      this.audit({ kind: paused ? "guests_paused" : "guests_resumed", actor: me.name });
    }
    return true;
  }

  /**
   * Sends a signed command and waits for the reply. `body` is passed on as exact text, because
   * that's what is signed. It can hold a Wi-Fi password, so it's never stored or logged.
   */
  async command(callerId: string, name: string, body: string): Promise<CommandResult> {
    const me = this.resident(callerId);
    if (me?.role !== "owner") return { ok: false, error: "unauthorized" };
    const ws = this.liveDevice();
    if (!ws) return { ok: false, error: "door_offline" };
    if (this.opening) return { ok: false, error: "busy" }; // never interrupt someone at the door

    const id = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + COMMAND_TTL;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const reply = new Promise<DeviceReply | null>((resolve) => {
      this.replies.set(id, resolve);
      timer = setTimeout(() => resolve(null), this.commandTimeout);
    });
    try {
      const mac = await hmacHex(this.env.CMD_HMAC_KEY, `cmd|${id}|${exp}|${body}`);
      try { ws.send(JSON.stringify({ t: "cmd", id, exp, mac, body })); } catch { return { ok: false, error: "door_offline" }; }
      const r = await reply;
      if (!r) return { ok: false, error: "unconfirmed" };
      if (!r.ok) return r.err === "busy" ? { ok: false, error: "busy" } : { ok: false, error: "device_failed", detail: r.err };
      if (name === "info") this.saveInfo(r.data);
      if (["wifi", "bot", "restart"].includes(name)) this.audit({ kind: "control", actor: me.name, detail: name });
      return { ok: true, data: JSON.stringify(r.data ?? null) };
    } finally {
      clearTimeout(timer);
      this.replies.delete(id);
    }
  }

  // ---- Opening ----

  async guestOpen(codeHash: string, ipHash: string): Promise<OpenResult> {
    const now = this.now();
    if (this.guestsPaused() || this.lockedOut(ipHash, now)) return "invalid_code";

    const pass = this.one<PassRow>("SELECT * FROM passes WHERE code_hash = ?", codeHash);
    if (!pass || !this.usable(pass, now)) {
      this.recordFailure(ipHash, now);
      return "invalid_code";
    }
    return this.press(
      { kind: "guest_open", actor: pass.label, passId: pass.id },
      () => this.sql.exec("UPDATE passes SET uses = uses + 1 WHERE id = ?", pass.id),
      () => this.sql.exec("UPDATE passes SET uses = uses - 1 WHERE id = ? AND uses > 0", pass.id),
    );
  }

  /** The Worker has verified the passkey. Confirm the resident wasn't removed meanwhile. */
  async residentOpen(residentId: string): Promise<OpenResult> {
    const r = this.resident(residentId);
    if (!r) return "unauthorized";
    return this.press({ kind: "resident_open", actor: r.name });
  }

  private usable(p: PassRow, now: number): boolean {
    return p.revoked_at === null
      && p.starts_at <= now
      && (p.expires_at === null || p.expires_at > now)
      && (p.max_uses === null || p.uses < p.max_uses)
      && (p.schedule === null || inSchedule(JSON.parse(p.schedule) as Schedule, now));
  }

  private failures(since: number, ipHash?: string): number {
    const row = ipHash === undefined
      ? this.one<{ n: number }>("SELECT COUNT(*) AS n FROM attempts WHERE at > ?", since)
      : this.one<{ n: number }>("SELECT COUNT(*) AS n FROM attempts WHERE at > ? AND ip_hash = ?", since, ipHash);
    return row?.n ?? 0;
  }

  private lockedOut(ipHash: string, now: number): boolean {
    return this.failures(now - IP_LIMIT.window, ipHash) >= IP_LIMIT.failures
      || this.failures(now - GLOBAL_LIMIT.window) >= GLOBAL_LIMIT.failures;
  }

  // Not called while locked out, so hammering a locked door can't extend the lockout or flood the log.
  private recordFailure(ipHash: string, now: number) {
    this.sql.exec("INSERT INTO attempts (ip_hash, at) VALUES (?, ?)", ipHash, now);
    this.audit({ kind: "guest_denied" });
    if (this.failures(now - GLOBAL_LIMIT.window) >= GLOBAL_LIMIT.failures) {
      this.audit({ kind: "lockout", detail: "everyone" });
    } else if (this.failures(now - IP_LIMIT.window, ipHash) >= IP_LIMIT.failures) {
      this.audit({ kind: "lockout", detail: "visitor" });
    }
  }

  private async press(who: Audit, claim?: () => void, refund?: () => void): Promise<OpenResult> {
    const ws = this.liveDevice();
    if (!ws) { this.audit({ ...who, result: "door_offline" }); return "door_offline"; }
    if (this.opening) return "busy";
    // No `await` between the caller's checks and here, so a one-use code can't be claimed twice.
    this.opening = true;
    claim?.();

    const id = crypto.randomUUID();
    let result: OpenResult;
    let detail: string | undefined;
    try {
      const exp = Math.floor(Date.now() / 1000) + COMMAND_TTL;
      const mac = await hmacHex(this.env.CMD_HMAC_KEY, `open|${id}|${exp}`);
      const reply = new Promise<{ ok: boolean; err?: string } | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), this.resultTimeout);
        this.pending = { id, settle: (r) => { clearTimeout(timer); resolve(r); } };
      });
      let sent = true;
      try { ws.send(JSON.stringify({ t: "open", id, exp, mac })); } catch { sent = false; }
      if (!sent) {
        this.pending!.settle({ ok: false });
        refund?.();
        result = "door_offline";
      } else {
        const r = await reply;
        if (r === null) result = "unconfirmed"; // It may have opened, so the use stays spent.
        else if (r.ok) result = "opened";
        else { result = "press_failed"; detail = r.err; refund?.(); }
      }
    } finally {
      this.pending = null;
      this.opening = false;
    }
    this.audit({ ...who, result, detail }, id);
    return result;
  }

  // ---- Passkeys ----

  createChallenge(challenge: string, purpose: Purpose, context?: string): string {
    const id = crypto.randomUUID();
    this.sql.exec("DELETE FROM challenges WHERE expires_at <= ?", this.now());
    this.sql.exec("INSERT INTO challenges (id, challenge, purpose, context, expires_at) VALUES (?,?,?,?,?)",
      id, challenge, purpose, context ?? null, this.now() + (purpose === "control" ? CONTROL_CHALLENGE_TTL : CHALLENGE_TTL));
    return id;
  }

  /** Single use: gone after the first look, whatever happens next. */
  takeChallenge(id: string, purpose: Purpose): { challenge: string; context: string | null } | null {
    const row = this.one<{ challenge: string; purpose: string; context: string | null; expires_at: number }>(
      "DELETE FROM challenges WHERE id = ? RETURNING challenge, purpose, context, expires_at", id);
    if (!row || row.purpose !== purpose || row.expires_at <= this.now()) return null;
    return { challenge: row.challenge, context: row.context };
  }

  getCredential(id: string) {
    const c = this.one<{ resident_id: string; public_key: ArrayBuffer; counter: number }>(
      "SELECT resident_id, public_key, counter FROM credentials WHERE id = ?", id);
    return c ? { residentId: c.resident_id, publicKey: new Uint8Array(c.public_key), counter: c.counter } : null;
  }

  setCounter(id: string, counter: number) {
    this.sql.exec("UPDATE credentials SET counter = ? WHERE id = ?", counter, id);
  }

  private resident(id: string) { return this.one<ResidentRow>("SELECT * FROM residents WHERE id = ?", id); }

  getResident(id: string): ResidentRow | null { return this.resident(id) ?? null; }

  // ---- Registration ----

  private registration(hash: string, kind: "setup" | "invite"): { name: string | null; createdBy: string | null } | null {
    const t = this.one<{ kind: string; name: string | null; created_by: string | null; expires_at: number | null; used_at: number | null }>(
      "SELECT kind, name, created_by, expires_at, used_at FROM registration_tokens WHERE hash = ?", hash);
    // A setup token is checked against the secret by the Worker. It has no row until it's used.
    if (kind === "setup") return t ? null : { name: null, createdBy: null };
    if (!t || t.kind !== "invite" || t.used_at !== null || (t.expires_at ?? 0) <= this.now()) return null;
    return { name: t.name, createdBy: t.created_by };
  }

  checkRegistration(hash: string, kind: "setup" | "invite") { return this.registration(hash, kind); }

  completeRegistration(r: {
    hash: string; kind: "setup" | "invite"; residentId: string; name: string;
    credential: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] };
  }): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (!this.registration(r.hash, r.kind)) return false;
      if (this.one("SELECT id FROM credentials WHERE id = ?", r.credential.id)) return false;
      const now = this.now();
      this.sql.exec(
        `INSERT INTO registration_tokens (hash, kind, name, used_at) VALUES (?,?,?,?)
         ON CONFLICT (hash) DO UPDATE SET used_at = excluded.used_at`, r.hash, r.kind, r.name, now);
      this.sql.exec("INSERT INTO residents (id, name, role, created_at) VALUES (?,?,?,?)",
        r.residentId, r.name, r.kind === "setup" ? "owner" : "resident", now);
      this.sql.exec("INSERT INTO credentials (id, resident_id, public_key, counter, transports, created_at) VALUES (?,?,?,?,?,?)",
        r.credential.id, r.residentId, r.credential.publicKey.slice().buffer, r.credential.counter,
        JSON.stringify(r.credential.transports ?? []), now);
      this.audit({ kind: "resident_added", actor: r.name });
      return true;
    });
  }

  // ---- Admin. Every method re-checks the caller, so removal takes effect at once. ----

  adminState(callerId: string) {
    const me = this.resident(callerId);
    if (!me) return null;
    const now = this.now();
    const passes = this.sql.exec<PassRow>(
      `SELECT * FROM passes WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       AND (max_uses IS NULL OR uses < max_uses) ORDER BY created_at DESC`, now).toArray();
    const activity = this.sql.exec<{ id: string; at: number; kind: string; actor: string | null; result: string | null; detail: string | null }>(
      // Roommates don't need to see what the owner does to the hardware.
      "SELECT id, at, kind, actor, result, detail FROM audit WHERE kind != 'control' OR ? = 'owner' ORDER BY at DESC, rowid DESC LIMIT 40",
      me.role).toArray();
    const residents = this.sql.exec<ResidentRow>("SELECT * FROM residents ORDER BY created_at").toArray();
    const invites = this.sql.exec<{ hash: string; name: string; expires_at: number }>(
      "SELECT hash, name, expires_at FROM registration_tokens WHERE kind = 'invite' AND used_at IS NULL AND expires_at > ?", now).toArray();
    return {
      me: { id: me.id, name: me.name, role: me.role },
      guestsPaused: this.guestsPaused(),
      passes: passes.map((p) => ({
        id: p.id, label: p.label, tail: p.tail, expiresAt: p.expires_at,
        schedule: p.schedule ? (JSON.parse(p.schedule) as Schedule) : null, maxUses: p.max_uses, uses: p.uses,
      })),
      activity,
      residents: [
        ...residents.map((r) => ({ id: r.id, name: r.name, role: r.role, pending: false })),
        ...invites.map((i) => ({ id: i.hash, name: i.name, role: "resident" as Role, pending: true })),
      ],
    };
  }

  /** Returns "taken" on a hash collision so the Worker can draw another code. */
  createPass(callerId: string, p: {
    label: string; kind: PassKind; maxUses: number | null; schedule: Schedule | null; codeHash: string; tail: string;
  }): { id: string } | "taken" | null {
    const me = this.resident(callerId);
    if (!me) return null;
    if (this.one("SELECT id FROM passes WHERE code_hash = ?", p.codeHash)) return "taken";
    const now = this.now();
    const expires = { hour: now + HOUR, tonight: endOfLocalDay(now), week: now + 7 * DAY, weekly: null }[p.kind];
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO passes (id, label, code_hash, tail, starts_at, expires_at, schedule, max_uses, created_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, p.label, p.codeHash, p.tail, now, expires, p.schedule ? JSON.stringify(p.schedule) : null, p.maxUses, me.id, now);
    this.audit({ kind: "pass_created", actor: me.name, passId: id, detail: p.label });
    return { id };
  }

  revokePass(callerId: string, id: string): boolean {
    const me = this.resident(callerId);
    if (!me) return false;
    const p = this.one<{ label: string }>(
      "UPDATE passes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING label", this.now(), id);
    if (p) this.audit({ kind: "pass_revoked", actor: me.name, passId: id, detail: p.label });
    return true;
  }

  createInvite(callerId: string, name: string, hash: string): { expiresAt: number } | null {
    const me = this.resident(callerId);
    if (me?.role !== "owner") return null;
    const expiresAt = this.now() + INVITE_TTL;
    this.sql.exec("INSERT INTO registration_tokens (hash, kind, name, created_by, expires_at) VALUES (?,?,?,?,?)",
      hash, "invite", name, me.id, expiresAt);
    this.audit({ kind: "invite_created", actor: me.name, detail: name });
    return { expiresAt };
  }

  /**
   * Removes a resident, or cancels a pending invite. Also revokes the passes that
   * resident made, since they know those codes and could keep using them.
   */
  removeResident(callerId: string, id: string): "ok" | "unauthorized" | "self" {
    const me = this.resident(callerId);
    if (me?.role !== "owner") return "unauthorized";
    if (id === me.id) return "self";
    this.ctx.storage.transactionSync(() => {
      const target = this.resident(id);
      if (target) {
        this.sql.exec("DELETE FROM credentials WHERE resident_id = ?", id);
        this.sql.exec("DELETE FROM residents WHERE id = ?", id);
        this.sql.exec("DELETE FROM registration_tokens WHERE kind = 'invite' AND used_at IS NULL AND created_by = ?", id);
        this.sql.exec("UPDATE passes SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL", this.now(), id);
        this.audit({ kind: "resident_removed", actor: me.name, detail: target.name });
      } else {
        this.sql.exec("DELETE FROM registration_tokens WHERE kind = 'invite' AND used_at IS NULL AND hash = ?", id);
      }
    });
    return "ok";
  }
}
