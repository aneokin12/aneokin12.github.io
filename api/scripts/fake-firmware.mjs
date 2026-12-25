// The Atom's side of the control protocol, for local development and tests. Mirrors handleControl()
// in firmware/src/main.cpp. Joining a network works unless the password is "wrongwrong".
export class FakeFirmware {
  constructor({ onWifiSwitch = () => {}, sendInfo = () => {}, switchTime = 3000 } = {}) {
    Object.assign(this, { onWifiSwitch, sendInfo, switchTime });
    this.log = [];
    this.started = Date.now();
    this.s = { ssid: "Old Net", backup: undefined, bot: "c1:22:33:44:55:66", botPw: false, usb: undefined, trial: undefined };
  }
  info() {
    const s = this.s;
    return { v: "2.0.0", wifi: true, ssid: s.ssid, rssi: -58, ip: "192.168.1.40", backup: s.backup, server: true, ready: true,
      bot: s.bot, botPw: s.botPw, up: Math.floor((Date.now() - this.started) / 1000) + 7500, heap: 91000, minHeap: 62000,
      reset: "power", usb: s.usb || undefined, trial: s.trial, press: { ok: true, ago: 900 } };
  }
  /** Returns { ok, err?, data? }. */
  async handle(cmd, overUsb = false) {
    if (cmd.c !== "info") this.log.push(cmd);
    switch (cmd.c) {
      case "info":
        if (overUsb && this.s.usb !== cmd.host) { this.s.usb = cmd.host; setTimeout(() => this.sendInfo(this.info()), 0); }
        return { ok: true, data: this.info() };
      case "wifi_scan":
        return { ok: true, data: { nets: [{ ssid: "New Net", rssi: -48 }, { ssid: "Old Net", rssi: -58 }, { ssid: "Cafe <b>Guest</b>", rssi: -71, open: true }, { ssid: "Office", rssi: -80, login: true }] } };
      case "bot_scan":
        return { ok: true, data: { bots: [{ mac: "aa:bb:cc:00:11:22", rssi: -77, bot: false }, { mac: "c1:22:33:44:55:66", rssi: -52, bot: true }] } };
      case "bot":
        this.s.bot = cmd.mac;
        if (cmd.password !== undefined) this.s.botPw = cmd.password !== "";
        return { ok: true };
      case "wifi": {
        this.s.trial = undefined;
        const ok = cmd.password !== "wrongwrong";
        setTimeout(() => {
          this.s.trial = { ssid: cmd.ssid, ok, ...(ok ? {} : { err: "password" }) };
          if (ok) { if (cmd.ssid !== this.s.ssid) this.s.backup = this.s.ssid; this.s.ssid = cmd.ssid; }
          this.sendInfo(this.info());
        }, this.switchTime);
        this.onWifiSwitch(this.switchTime);
        return { ok: true };
      }
      case "press": return overUsb ? { ok: true } : { ok: false, err: "unsupported" };
      case "identify": case "restart": return { ok: true };
      default: return { ok: false, err: "unsupported" };
    }
  }
}
