// Stands in for the ESP32. Usage: npm run device -- [ok|fail|silent|old] [ws://localhost:8787]
// "old" ignores control commands, like firmware from before the control page.
// Set DEVICE_SECRET and CMD_HMAC_KEY to override the local development values.
import { createHmac, timingSafeEqual } from "node:crypto";
import WebSocket from "ws";
import { FakeFirmware } from "./fake-firmware.mjs";

const [mode = "ok", base = "ws://localhost:8787"] = process.argv.slice(2);
const secret = process.env.DEVICE_SECRET ?? "local-device-secret";
const key = process.env.CMD_HMAC_KEY ?? "local-cmd-key";
const seen = new Set();
let socket;
const firmware = new FakeFirmware({
  sendInfo: (data) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ t: "info", data })),
  onWifiSwitch: () => setTimeout(() => socket.close(), 300), // drops off, then reconnects
});

function connect() {
  const ws = new WebSocket(`${base}/device`, { headers: { Authorization: `Bearer ${secret}` } });
  socket = ws;
  const timer = setInterval(() => ws.readyState === ws.OPEN && ws.send("ping"), 30_000);
  ws.on("open", () => { console.log(`connected, mode: ${mode}`); ws.send("ping"); if (mode !== "old") firmware.sendInfo(firmware.info()); });
  ws.on("message", async (raw) => {
    const text = String(raw);
    if (text === "pong") return;
    const m = JSON.parse(text);
    if (m.t !== "open" && (m.t !== "cmd" || mode === "old")) return;
    const signed = m.t === "open" ? `open|${m.id}|${m.exp}` : `cmd|${m.id}|${m.exp}|${m.body}`;
    const want = createHmac("sha256", key).update(signed).digest();
    const got = Buffer.from(m.mac, "hex");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return console.log("bad signature");
    if (m.exp < Date.now() / 1000 || seen.has(m.id)) return console.log("expired or repeated");
    seen.add(m.id);
    if (m.t === "cmd") {
      const cmd = JSON.parse(m.body);
      console.log(`command ${cmd.c}`);
      return ws.send(JSON.stringify({ t: "reply", id: m.id, ...(await firmware.handle(cmd)) }));
    }
    console.log(`press ${m.id}`);
    if (mode === "silent") return;
    setTimeout(() => ws.send(JSON.stringify({ t: "result", id: m.id, ...(mode !== "fail" ? { ok: true } : { ok: false, err: "ble_connect" }) })), 800);
  });
  ws.on("error", (e) => console.log(e.message));
  ws.on("close", (code) => {
    clearInterval(timer);
    console.log(`closed (${code})`);
    if (code !== 4000) setTimeout(connect, 2000); // 4000 = another device took over
  });
}
connect();
