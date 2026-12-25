import { describe, expect, it } from "vitest";
import { generateCode, hmacHex, ipBucket, normalizeCode, readToken, signToken } from "../src/crypto";
import { endOfLocalDay, inSchedule, parseSchedule } from "../src/time";

describe("crypto", () => {
  it("matches the shared command-signature vector", async () => {
    expect(await hmacHex("test-key", "open|11111111-2222-4333-8444-555555555555|1800000000"))
      .toBe("6cae0492f48cd7b61f9bd08f67e9161c1c974dd20b5a9dbbb7ef5e52fc0f5a27");
  });
  it("matches the shared control-command vector", async () => {
    expect(await hmacHex("test-key", 'cmd|11111111-2222-4333-8444-555555555555|1800000000|{"c":"wifi","ssid":"Home","password":"pässword"}'))
      .toBe("3b69772ce494623bd9e9b871b1a07fe1720fd9c7a2d333d59dd5365434ebe3ec");
  });
  it("makes readable codes that use the whole alphabet", () => {
    const codes = Array.from({ length: 500 }, generateCode);
    for (const c of codes) expect(c).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(new Set(codes.join("")).size).toBe(31);
    expect(new Set(codes).size).toBe(500);
  });
  it("normalizes typed codes", () => {
    expect(normalizeCode(" k7q2-mxt4 ")).toBe("K7Q2MXT4");
  });
  it("treats an IPv6 /64 as one visitor", () => {
    expect(ipBucket("2001:db8:1:2:3:4:5:6")).toBe(ipBucket("2001:db8:1:2::9"));
    expect(ipBucket("2001:db8:1:2::1")).not.toBe(ipBucket("2001:db8:1:3::1"));
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
  });
  it("rejects forged and expired admin tokens", async () => {
    const t = await signToken("k", "me", 1000, "admin");
    expect(await readToken("k", t, 999, "admin")).toBe("me");
    expect(await readToken("k", t, 999, "control")).toBeNull();
    expect(await readToken("k", t, 1000, "admin")).toBeNull();
    expect(await readToken("other", t, 999, "admin")).toBeNull();
    expect(await readToken("k", "x" + t, 999, "admin")).toBeNull();
    expect(await readToken("k", "", 999, "admin")).toBeNull();
  });
});

describe("Los Angeles time", () => {
  const thursday9to12 = { weekday: 4, start: "09:00", end: "12:00" };
  it("keeps weekly windows on local time across daylight saving", () => {
    // Thu Mar 4 2027 is PST (UTC-8). Clocks change Mar 14. Thu Mar 18 is PDT (UTC-7).
    expect(inSchedule(thursday9to12, Date.UTC(2027, 2, 4, 16, 59))).toBe(false); // 8:59
    expect(inSchedule(thursday9to12, Date.UTC(2027, 2, 4, 17, 0))).toBe(true); // 9:00
    expect(inSchedule(thursday9to12, Date.UTC(2027, 2, 18, 16, 0))).toBe(true); // 9:00
    expect(inSchedule(thursday9to12, Date.UTC(2027, 2, 18, 19, 0))).toBe(false); // 12:00
    expect(inSchedule(thursday9to12, Date.UTC(2027, 2, 19, 17, 0))).toBe(false); // Friday
  });
  it("ends 'tonight' at local midnight, including on clock-change days", () => {
    expect(endOfLocalDay(Date.UTC(2027, 0, 6, 3, 0))).toBe(Date.UTC(2027, 0, 6, 8)); // 7 PM PST
    expect(endOfLocalDay(Date.UTC(2027, 2, 14, 9, 0))).toBe(Date.UTC(2027, 2, 15, 7)); // 1 AM, spring forward
    expect(endOfLocalDay(Date.UTC(2027, 10, 7, 7, 30))).toBe(Date.UTC(2027, 10, 8, 8)); // 12:30 AM, fall back
  });
  it("validates schedules", () => {
    expect(parseSchedule(thursday9to12)).toEqual(thursday9to12);
    for (const bad of [null, {}, { ...thursday9to12, weekday: 7 }, { ...thursday9to12, end: "08:00" }, { ...thursday9to12, start: "9:00" }])
      expect(parseSchedule(bad)).toBeNull();
  });
});
