import { evictDurableObject, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  call, connectDevice, door, freshStart, guestOpen, inDoor, makePass, makePasskey, owner, passkeyCall, post,
  register, setClock, SETUP, signIn, unlock,
} from "./helpers";

const uses = (id: string) => inDoor((_, s) => s.storage.sql.exec<{ uses: number }>("SELECT uses FROM passes WHERE id = ?", id).one().uses);

beforeEach(freshStart);

describe("guest codes", () => {
  it("opens with a valid code, hyphen or not, and tells no one the door is offline", async () => {
    const { auth } = await owner();
    const { code } = await makePass(auth, { maxUses: 5 });
    expect((await guestOpen("WRNGCDE2")).json).toEqual({ error: "invalid_code" });
    expect(await guestOpen(code)).toMatchObject({ status: 503, json: { error: "door_offline" } });
    const device = await connectDevice();
    expect((await call("GET", "/status")).json).toEqual({ online: true });
    expect(await guestOpen(`${code.slice(0, 4)}-${code.slice(4).toLowerCase()}`)).toMatchObject({ status: 200, json: { result: "opened" } });
    expect(device.opens).toHaveLength(1);
  });

  it("lets exactly one of two racing guests use a one-use code", async () => {
    const { auth } = await owner();
    const { id, code } = await makePass(auth);
    const device = await connectDevice();
    const results = await Promise.all([guestOpen(code, "203.0.113.1"), guestOpen(code, "203.0.113.2")]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(device.opens).toHaveLength(1);
    expect(await uses(id)).toBe(1);
  });

  it("answers every kind of bad code identically", async () => {
    const { auth } = await owner();
    await connectDevice();
    const now = Date.UTC(2027, 2, 4, 17, 0); // Thu 9 AM
    await setClock(now);
    const weekly = await makePass(auth, { kind: "weekly", maxUses: null, schedule: { weekday: 5, start: "09:00", end: "12:00" } });
    const revoked = await makePass(auth);
    await call("DELETE", `/admin/passes/${revoked.id}`, undefined, auth);
    const used = await makePass(auth);
    expect((await guestOpen(used.code, "198.51.100.1")).status).toBe(200);
    const expired = await makePass(auth);
    await setClock(now + 3_600_000);
    const answers = [];
    for (const [i, code] of [weekly.code, revoked.code, used.code, expired.code, "ZZZZZZZZ", "short", ""].entries())
      answers.push(await guestOpen(code, `198.51.100.${i + 10}`));
    expect(new Set(answers.map((a) => `${a.status} ${a.text}`))).toEqual(new Set(['403 {"error":"invalid_code"}']));
  });

  it("honors a weekly window", async () => {
    const { auth } = await owner();
    await connectDevice();
    await setClock(Date.UTC(2027, 2, 18, 16, 30)); // Thu 9:30 AM PDT
    const { code } = await makePass(auth, { kind: "weekly", maxUses: null, schedule: { weekday: 4, start: "09:00", end: "12:00" } });
    expect((await guestOpen(code)).status).toBe(200);
    await setClock(Date.UTC(2027, 2, 18, 19, 0)); // noon
    expect((await guestOpen(code)).status).toBe(403);
  });

  it("requires Turnstile, solved on this site", async () => {
    for (const token of ["robot", "elsewhere", ""])
      expect(await guestOpen("ABCDEFGH", undefined, token)).toMatchObject({ status: 403, json: { error: "bot_check_failed" } });
  });
});

describe("lockouts", () => {
  it("locks one visitor after 5 failures, then clears", async () => {
    const { auth } = await owner();
    await connectDevice();
    const { code } = await makePass(auth, { maxUses: null });
    for (let i = 0; i < 5; i++) await guestOpen("WRNGCDE2");
    expect((await guestOpen(code)).json).toEqual({ error: "invalid_code" });
    expect((await guestOpen(code, "203.0.113.99")).status).toBe(200);
    await setClock(Date.now() + 10 * 60_000 + 1000);
    expect((await guestOpen(code)).status).toBe(200);
  });

  it("pauses all guests after 20 failures, but never residents", async () => {
    const { key, auth } = await owner();
    await connectDevice();
    const { code } = await makePass(auth, { maxUses: null, kind: "week" });
    for (let i = 0; i < 20; i++) await guestOpen("WRNGCDE2", `198.51.100.${i}`);
    expect((await guestOpen(code, "203.0.113.99")).status).toBe(403);
    expect((await unlock(key)).status).toBe(200);
    await setClock(Date.now() + 3_600_000 + 1000);
    expect((await guestOpen(code, "203.0.113.99")).status).toBe(200);
  });
});

describe("device results", () => {
  it("keeps the open when offline, refunds it on failure, spends it on silence", async () => {
    const { auth } = await owner();
    await inDoor((d) => { d.resultTimeout = 50; });
    const { id, code } = await makePass(auth, { maxUses: 3 });
    expect((await guestOpen(code)).status).toBe(503);
    expect(await uses(id)).toBe(0);

    const device = await connectDevice("fail");
    expect(await guestOpen(code)).toMatchObject({ status: 502, json: { error: "press_failed" } });
    expect(await uses(id)).toBe(0);

    device.mode = "silent";
    expect(await guestOpen(code)).toMatchObject({ status: 504, json: { error: "unconfirmed" } });
    expect(await uses(id)).toBe(1);

    // A late answer corrects the log without refunding.
    device.send({ t: "result", id: device.opens[1]!.id, ok: true });
    await new Promise((r) => setTimeout(r, 20));
    const last = (await call("GET", "/admin/state", undefined, auth)).json.activity[0];
    expect(last).toMatchObject({ kind: "guest_open", result: "opened", detail: "late" });
  });

  it("says busy while another open is in flight", async () => {
    const { key } = await owner();
    await inDoor((d) => { d.resultTimeout = 300; });
    await connectDevice("silent");
    const results = await Promise.all([unlock(key), unlock(key)]);
    expect(results.map((r) => r.status).sort()).toEqual([409, 504]);
  });

  it("ignores junk and answers to commands it never sent", async () => {
    const { key } = await owner();
    await inDoor((d) => { d.resultTimeout = 100; });
    const device = await connectDevice("silent");
    const pending = unlock(key);
    for (const junk of ["{", "null", "[]", '{"t":"result","id":"nope","ok":true}', "x".repeat(5000)]) device.ws.send(junk);
    expect((await pending).status).toBe(504);
  });
});

describe("device socket", () => {
  it("requires the secret", async () => {
    for (const Authorization of ["", "Bearer wrong"]) {
      const res = await SELF.fetch("https://door-api.test/device", { headers: { Upgrade: "websocket", Authorization } });
      expect(res.status).toBe(401);
    }
  });

  it("replaces the old connection with the new one", async () => {
    const { key } = await owner();
    const first = await connectDevice();
    const second = await connectDevice();
    expect((await unlock(key)).status).toBe(200);
    expect(first.closed).toBe(4000);
    expect([first.opens.length, second.opens.length]).toEqual([0, 1]);
  });

  it("goes offline when the device disconnects, and survives hibernation", async () => {
    const { key } = await owner();
    const device = await connectDevice();
    await evictDurableObject(door(), { webSockets: "hibernate" });
    expect((await call("GET", "/status")).json).toEqual({ online: true });
    expect((await unlock(key)).status).toBe(200);
    device.ws.close();
    await new Promise((r) => setTimeout(r, 20));
    expect((await call("GET", "/status")).json).toEqual({ online: false });
  });
});

describe("passkeys", () => {
  it("rejects reused, expired and wrong-purpose challenges", async () => {
    const { key } = await owner();
    await connectDevice();
    const o = (await post("/auth/options", { purpose: "unlock" })).json;
    const body = { challengeId: o.challengeId, response: await key.sign(o.options) };
    expect((await post("/resident/open", body)).status).toBe(200);
    expect((await post("/resident/open", body)).status).toBe(401);

    expect((await passkeyCall(key, "admin", "/resident/open")).status).toBe(401);
    expect((await passkeyCall(key, "unlock", "/admin/session")).status).toBe(401);

    const late = (await post("/auth/options", { purpose: "unlock" })).json;
    await setClock(Date.now() + 61_000);
    expect((await post("/resident/open", { challengeId: late.challengeId, response: await key.sign(late.options) })).status).toBe(401);
  });

  it("burns a challenge even when verification fails", async () => {
    const { key } = await owner();
    await connectDevice();
    const o = (await post("/auth/options", { purpose: "unlock" })).json;
    expect((await post("/resident/open", { challengeId: o.challengeId, response: { id: "junk" } })).status).toBe(401);
    expect((await post("/resident/open", { challengeId: o.challengeId, response: await key.sign(o.options) })).status).toBe(401);
  });

  it("rejects the wrong site, unknown keys, forged signatures, and passkeys used without Face ID", async () => {
    const { key } = await owner();
    const device = await connectDevice();
    expect((await passkeyCall(key, "unlock", "/resident/open", { origin: "https://evil.example" })).status).toBe(401);
    expect((await passkeyCall(key, "unlock", "/resident/open", { origin: "http://localhost:8000" })).status).toBe(401);
    expect((await passkeyCall(key, "unlock", "/resident/open", { flags: 0x01 })).status).toBe(401);
    const stranger = await makePasskey();
    expect((await unlock(stranger)).status).toBe(401);
    const o = (await post("/auth/options", { purpose: "unlock" })).json;
    const forged = { ...(await stranger.sign(o.options)), id: key.id, rawId: key.id };
    expect((await post("/resident/open", { challengeId: o.challengeId, response: forged })).status).toBe(401);
    expect(device.opens).toHaveLength(0);
  });

  it("blocks other origins", async () => {
    const res = await post("/auth/options", { purpose: "unlock" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).not.toBe("https://evil.example");
    const pre = await SELF.fetch("https://door-api.test/admin/passes", {
      method: "OPTIONS", headers: { Origin: "https://aneokin12.github.io", "Access-Control-Request-Method": "POST" },
    });
    expect(pre.headers.get("access-control-allow-origin")).toBe("https://aneokin12.github.io");
  });
});

describe("registration and residents", () => {
  it("accepts the setup token once", async () => {
    expect((await register("wrong-token", "Mallory")).status).toBe(401);
    expect((await register(SETUP, "Owner")).status).toBe(200);
    expect((await register(SETUP, "Mallory")).status).toBe(401);
  });

  it("lets only one of two racing registrations use a token", async () => {
    const a = await makePasskey(), b = await makePasskey();
    const oa = (await post("/register/options", { token: SETUP, name: "A" })).json;
    const ob = (await post("/register/options", { token: SETUP, name: "B" })).json;
    const r = await Promise.all([
      post("/register/verify", { token: SETUP, challengeId: oa.challengeId, response: await a.register(oa.options) }),
      post("/register/verify", { token: SETUP, challengeId: ob.challengeId, response: await b.register(ob.options) }),
    ]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 401]);
  });

  it("runs an invite from start to removal", async () => {
    const boss = await owner();
    await connectDevice();
    const { inviteToken } = (await post("/admin/invites", { name: "Sam" }, boss.auth)).json;
    const pending = (await call("GET", "/admin/state", undefined, boss.auth)).json.residents;
    expect(pending).toMatchObject([{ name: "Owner" }, { name: "Sam", pending: true }]);

    const sam = await register(inviteToken);
    expect(sam.status).toBe(200);
    expect((await register(inviteToken)).status).toBe(401);
    expect((await unlock(sam.key)).status).toBe(200);

    const samAuth = await signIn(sam.key);
    const samPass = await makePass(samAuth, { maxUses: null });
    const state = (await call("GET", "/admin/state", undefined, samAuth)).json;
    expect(state.me).toMatchObject({ name: "Sam", role: "resident" });
    const ownerId = state.residents.find((r: any) => r.role === "owner").id;
    expect((await post("/admin/invites", { name: "X" }, samAuth)).status).toBe(401);
    expect((await call("DELETE", `/admin/residents/${ownerId}`, undefined, samAuth)).status).toBe(401);
    expect((await call("DELETE", `/admin/residents/${ownerId}`, undefined, boss.auth)).status).toBe(400);

    expect((await call("DELETE", `/admin/residents/${state.me.id}`, undefined, boss.auth)).status).toBe(200);
    expect((await call("GET", "/admin/state", undefined, samAuth)).status).toBe(401);
    expect((await unlock(sam.key)).status).toBe(401);
    expect((await guestOpen(samPass.code)).status).toBe(403);
  });

  it("expires and cancels invites", async () => {
    const { auth } = await owner();
    const first = (await post("/admin/invites", { name: "Sam" }, auth)).json.inviteToken;
    const { residents } = (await call("GET", "/admin/state", undefined, auth)).json;
    await call("DELETE", `/admin/residents/${residents[1].id}`, undefined, auth);
    expect((await register(first)).status).toBe(401);
    const second = (await post("/admin/invites", { name: "Sam" }, auth)).json.inviteToken;
    await setClock(Date.now() + 86_400_000 + 1000);
    expect((await register(second)).status).toBe(401);
  });
});

describe("admin", () => {
  it("needs a session and valid input", async () => {
    expect((await call("GET", "/admin/state")).status).toBe(401);
    const { auth } = await owner();
    for (const bad of [{ label: "" }, { kind: "forever" }, { maxUses: 0 }, { maxUses: undefined }, { kind: "weekly" }])
      expect((await post("/admin/passes", { label: "x", kind: "hour", maxUses: 1, ...bad }, auth)).status).toBe(400);
  });

  it("never returns or stores a full code after creation", async () => {
    const { auth } = await owner();
    const { code } = await makePass(auth);
    expect((await call("GET", "/admin/state", undefined, auth)).text).not.toContain(code);
    const dump = await inDoor((_, s) => JSON.stringify(s.storage.sql.exec("SELECT * FROM passes").toArray()));
    expect(dump).not.toContain(code);
  });

  it("purges old rows but keeps used setup tokens", async () => {
    await owner();
    await guestOpen("WRNGCDE2");
    await setClock(Date.now() + 91 * 86_400_000);
    await runDurableObjectAlarm(door());
    const n = (t: string) => inDoor((_, s) => s.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`).one().n);
    expect([await n("audit"), await n("attempts"), await n("registration_tokens")]).toEqual([0, 0, 1]);
  });
});
