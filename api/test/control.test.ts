import { beforeEach, describe, expect, it } from "vitest";
import {
  call, connectDevice, controlSession, freshStart, guestOpen, inDoor, makePass, owner, passkeyCall, post, register,
  signIn, unlock,
} from "./helpers";

beforeEach(freshStart);
const WIFI = { c: "wifi", ssid: "New Net", password: "correct horse" };
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("who gets in", () => {
  it("lets in the owner with a control Face ID prompt, and nobody else", async () => {
    const boss = await owner();
    const { inviteToken } = (await post("/admin/invites", { name: "Sam" }, boss.auth)).json;
    const sam = await register(inviteToken);
    const device = await connectDevice();

    expect((await controlSession(boss.key)).status).toBe(200);
    expect(await passkeyCall(sam.key, "control", "/control/session")).toMatchObject({ status: 403, json: { error: "owner_only" } });
    // Prompts for opening the door or managing passes don't count.
    expect((await passkeyCall(boss.key, "admin", "/control/session")).status).toBe(401);
    expect((await passkeyCall(boss.key, "unlock", "/control/session")).status).toBe(401);
    expect((await passkeyCall(boss.key, "control", "/resident/open")).status).toBe(401);

    // Neither does a guest-pass session, even the owner's.
    for (const auth of [{}, boss.auth, await signIn(sam.key), { Authorization: "Bearer x.y" }]) {
      expect((await call("GET", "/control/state", undefined, auth as Record<string, string>)).status).toBe(401);
      expect((await post("/control/command", WIFI, auth as Record<string, string>)).status).toBe(401);
      expect((await post("/control/guests", { paused: true }, auth as Record<string, string>)).status).toBe(401);
    }
    const { auth } = await controlSession(boss.key);
    expect((await call("GET", "/admin/state", undefined, auth)).status).toBe(401);
    expect(device.commands).toEqual([]);
  });

  it("stops working the moment someone is no longer the owner", async () => {
    const { key } = await owner();
    const { auth } = await controlSession(key);
    await connectDevice();
    await inDoor((_, s) => { s.storage.sql.exec("UPDATE residents SET role = 'resident'"); });
    expect((await post("/control/command", WIFI, auth)).status).toBe(401);
    expect(await inDoor((d, s) => d.command(s.storage.sql.exec<{ id: string }>("SELECT id FROM residents").one().id, "info", "{}")))
      .toEqual({ ok: false, error: "unauthorized" });
  });
});

describe("commands", () => {
  it("sends signed commands and returns replies", async () => {
    const { key } = await owner();
    const { auth } = await controlSession(key);
    expect(await post("/control/command", WIFI, auth)).toMatchObject({ status: 503, json: { error: "door_offline" } });

    const device = await connectDevice();
    device.reply = { ok: true, data: { nets: [{ ssid: "New Net", rssi: -40 }] } };
    expect((await post("/control/command", { c: "wifi_scan", junk: 1 }, auth)).json).toEqual({ ok: true, data: { nets: [{ ssid: "New Net", rssi: -40 }] } });
    device.reply = { ok: false, err: "busy" };
    expect((await post("/control/command", { c: "identify" }, auth)).status).toBe(409);
    device.reply = { ok: false, err: "invalid" };
    expect(await post("/control/command", { c: "bot", mac: "AA:BB:CC:DD:EE:FF" }, auth))
      .toMatchObject({ status: 502, json: { error: "device_failed", detail: "invalid" } });
    device.reply = { ok: true };
    expect((await post("/control/command", WIFI, auth)).status).toBe(200);
    expect(device.commands).toEqual([{ c: "wifi_scan" }, { c: "identify" }, { c: "bot", mac: "aa:bb:cc:dd:ee:ff" }, WIFI]);

    device.mode = "silent"; // what older firmware does
    await inDoor((d) => { d.commandTimeout = 50; });
    expect(await post("/control/command", { c: "restart" }, auth)).toMatchObject({ status: 504, json: { error: "unconfirmed" } });
  });

  it("rejects malformed commands before they reach the device", async () => {
    const { key } = await owner();
    const { auth } = await controlSession(key);
    const device = await connectDevice();
    const bad = [
      {}, { c: "press" }, { c: "constructor" }, { ...WIFI, ssid: "" }, { ...WIFI, ssid: "é".repeat(17) }, { ...WIFI, password: "short" },
      { ...WIFI, password: "x".repeat(64) }, { c: "wifi", ssid: "x" }, { c: "bot", mac: "nope" }, { c: "bot", mac: "aa:bb:cc:dd:ee:ff", password: "é" },
    ];
    for (const b of bad) expect((await post("/control/command", b, auth)).status).toBe(400);
    expect((await post("/control/guests", { paused: "yes" }, auth)).status).toBe(400);
    expect(device.commands).toEqual([]);
  });

  it("won't interrupt someone opening the door", async () => {
    const { key } = await owner();
    const { auth } = await controlSession(key);
    await inDoor((d) => { d.resultTimeout = 200; });
    const device = await connectDevice("silent");
    const opening = unlock(key);
    while (!device.opens.length) await wait(5);
    expect((await post("/control/command", { c: "restart" }, auth)).status).toBe(409);
    await opening;
  });

  it("never stores the Wi-Fi password, and hides control activity from roommates", async () => {
    const boss = await owner();
    const { auth } = await controlSession(boss.key);
    await connectDevice();
    await post("/control/command", WIFI, auth);
    const dump = await inDoor((_, s) => JSON.stringify(["audit", "settings"].map((t) => s.storage.sql.exec(`SELECT * FROM ${t}`).toArray())));
    expect(dump).toContain('"control"');
    expect(dump).not.toContain(WIFI.password);
    const { inviteToken } = (await post("/admin/invites", { name: "Sam" }, boss.auth)).json;
    const samAuth = await signIn((await register(inviteToken)).key);
    const kinds = async (a: Record<string, string>) => (await call("GET", "/admin/state", undefined, a)).json.activity.map((x: any) => x.kind);
    expect(await kinds(boss.auth)).toContain("control");
    expect(await kinds(samAuth)).not.toContain("control");
  });
});

describe("state", () => {
  it("remembers what the device last reported after it goes offline", async () => {
    const { key } = await owner();
    const { auth } = await controlSession(key);
    const state = async () => (await call("GET", "/control/state", undefined, auth)).json;
    expect(await state()).toMatchObject({ online: false, info: null, lastSeenAt: null, guestsPaused: false });
    const device = await connectDevice();
    device.send({ t: "info", data: { v: "2.0.0", ssid: "Home" } });
    device.send({ t: "info", data: "junk" });
    await wait();
    expect(await state()).toMatchObject({ online: true, info: { v: "2.0.0", ssid: "Home" } });
    device.ws.close();
    await wait();
    const after = await state();
    expect(after).toMatchObject({ online: false, info: { ssid: "Home" } });
    expect(Date.now() - after.lastSeenAt).toBeLessThan(5000);
  });

  it("pauses guest codes without telling guests, and never pauses residents", async () => {
    const { key, auth: admin } = await owner();
    const { auth } = await controlSession(key);
    await connectDevice();
    const { code } = await makePass(admin, { maxUses: null });
    await post("/control/guests", { paused: true }, auth);
    for (let i = 0; i < 7; i++) expect((await guestOpen(code)).json).toEqual({ error: "invalid_code" });
    expect((await unlock(key)).status).toBe(200);
    expect((await call("GET", "/admin/state", undefined, admin)).json.guestsPaused).toBe(true);
    await post("/control/guests", { paused: false }, auth);
    expect((await guestOpen(code)).status).toBe(200); // the tries while paused didn't count as wrong codes
  });
});
