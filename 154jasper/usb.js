// Talks to the Atom over USB with Web Serial, which only Chrome and Edge on a computer have.
import { ApiError } from "./api.js";

const BAUD = 115200;
const HELLO_EVERY = 5000;
const SILENT_AFTER = 9000; // opening the port can restart the Atom, which takes a few seconds
const NAME_KEY = "door-usb-computer";
// The USB chips M5Stack has put in the Atom Lite: FTDI, WCH, Silicon Labs.
const FILTERS = [0x0403, 0x1a86, 0x10c4].map((usbVendorId) => ({ usbVendorId }));

/**
 * state: unsupported  this browser can't do USB
 *        unpaired     never connected from this browser
 *        unplugged    connected before, not there now
 *        opening      plugged in, waiting for an answer
 *        in_use       plugged in, but another program has the port
 *        silent       plugged in, not answering (older firmware, or some other device)
 *        ready        plugged in and answering
 *        flashing     being given new firmware
 */
export class UsbLink {
  state = "unpaired";
  info = null;
  #port = null;
  #writer = null;
  #reader = null;
  #reading = null;
  #timer = null;
  #pending = new Map();
  #nextId = 1;
  #heardAt = 0;
  #openedAt = 0;
  #lost = null; // the port that was just unplugged, so waiting on it can stop early
  #queue = Promise.resolve();
  #onchange;

  constructor(onchange) { this.#onchange = onchange; }

  get computer() { return localStorage.getItem(NAME_KEY); }

  #set(state) {
    if (state !== "ready") this.info = null;
    this.state = state;
    this.#onchange();
  }

  async start() {
    if (!("serial" in navigator)) return this.#set("unsupported");
    navigator.serial.addEventListener("connect", this.#plugged);
    navigator.serial.addEventListener("disconnect", this.#unplugged);
    await this.retry();
  }

  // Opening and closing take several steps, and a loose cable can fire events in the middle of them.
  // Running one at a time keeps an old "unplugged" from overwriting a newer "plugged in".
  #inTurn(fn) {
    this.#queue = this.#queue.then(fn).catch(() => {});
    return this.#queue;
  }

  /** Tries every port this browser already has permission for. */
  retry() { return this.#inTurn(() => this.#tryAll()); }

  async #tryAll() {
    const ports = await navigator.serial.getPorts();
    if (!ports.length) return this.#set(this.computer ? "unplugged" : "unpaired");
    for (const port of ports) {
      await this.#attach(port);
      if (this.state === "ready") return;
    }
  }

  /** Shows the browser's port picker. Needs a click. */
  async pair(computer) {
    const port = await navigator.serial.requestPort({ filters: FILTERS });
    localStorage.setItem(NAME_KEY, computer);
    await this.#inTurn(() => this.#attach(port));
  }

  #plugged = () => { this.retry(); };
  #unplugged = (e) => {
    if (this.#port && e.target !== this.#port) return; // some other device
    this.#lost = this.#port;
    this.#inTurn(async () => {
      await this.#detach();
      await this.#tryAll();
    });
  };

  /** Can the firmware be replaced now? Works on an Atom that doesn't answer, too. */
  get canFlash() { return this.#port !== null && ["ready", "silent"].includes(this.state); }

  /** Lends the port to `work(port)`, then reconnects whether it worked or not. Resolves once that's done. */
  async flash(work) {
    let failure = null;
    await this.#inTurn(async () => {
      const port = this.#port;
      if (!port) { failure = new ApiError("door_offline"); return; }
      await this.#detach();
      this.#set("flashing");
      try { await work(port); } catch (err) { failure = err; }
      await port.close().catch(() => {}); // normally closed already
      await this.#attach(port);
    });
    if (failure) throw failure;
  }

  async #attach(port) {
    if (this.#port === port && this.state === "ready") return;
    await this.#detach();
    this.#set("opening");
    try {
      await port.open({ baudRate: BAUD, bufferSize: 8192 });
    } catch {
      return this.#set("in_use");
    }
    this.#port = port;
    this.#openedAt = Date.now();
    this.#heardAt = 0;
    // Both lines released is "run normally" on an ESP32. Otherwise they can hold it in reset.
    await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
    this.#writer = port.writable.getWriter();
    this.#reading = this.#read(port);
    this.#timer = setInterval(() => this.#hello(), HELLO_EVERY);
    // Ask often until the first answer, because the Atom may still be starting up.
    while (this.#lost !== port && this.state !== "ready" && Date.now() - this.#openedAt < SILENT_AFTER) {
      this.#hello();
      await new Promise((r) => setTimeout(r, 700));
    }
    if (this.#lost !== port && this.state !== "ready") this.#set("silent");
  }

  async #hello() {
    const port = this.#port;
    try {
      const info = await this.send({ c: "info", host: this.computer ?? "a computer" }, 4000);
      if (this.#port === port) this.#update(info);
    } catch {
      if (this.#port === port && this.state === "ready" && Date.now() - this.#heardAt > SILENT_AFTER) this.#set("silent");
    }
  }

  #update(info) {
    this.#heardAt = Date.now();
    this.info = info;
    this.state = "ready";
    this.#onchange();
  }

  async #read(port) {
    const decoder = new TextDecoder();
    let text = "";
    try {
      this.#reader = port.readable.getReader();
      for (;;) {
        const { value, done } = await this.#reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        const lines = text.split("\n");
        text = lines.pop().slice(-8192);
        for (const line of lines) if (line.startsWith("@")) this.#receive(line.slice(1));
      }
    } catch { /* unplugged: the disconnect event deals with it */ } finally {
      this.#reader?.releaseLock();
      this.#reader = null;
    }
  }

  #receive(json) {
    let m;
    try { m = JSON.parse(json); } catch { return; }
    if (m.t === "info") return this.#update(m.data);
    const waiting = m.t === "reply" && this.#pending.get(m.id);
    if (!waiting) return;
    if (m.ok) waiting.resolve(m.data ?? null);
    else waiting.reject(new ApiError(m.err === "busy" ? "busy" : "device_failed", m.err));
  }

  /** Sends one command and resolves with its data. */
  send(cmd, timeout = 25000) {
    const id = String(this.#nextId++);
    return new Promise((resolve, reject) => {
      if (!this.#writer) return reject(new ApiError("door_offline"));
      const timer = setTimeout(() => done(reject)(new ApiError("unconfirmed")), timeout);
      const done = (fn) => (v) => { clearTimeout(timer); this.#pending.delete(id); fn(v); };
      this.#pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.#writer.write(new TextEncoder().encode(`${JSON.stringify({ id, ...cmd })}\n`))
        .catch(() => this.#pending.get(id)?.reject(new ApiError("door_offline")));
    });
  }

  async #detach() {
    const port = this.#port;
    this.#port = null;
    this.#lost = null;
    clearInterval(this.#timer);
    for (const p of [...this.#pending.values()]) p.reject(new ApiError("door_offline"));
    if (!port) return;
    await this.#reader?.cancel().catch(() => {});
    await this.#reading;
    this.#writer?.releaseLock();
    this.#writer = null;
    await port.close().catch(() => {});
  }

  /** Frees the port, so other programs can use it. */
  async stop() {
    if (!("serial" in navigator)) return;
    navigator.serial.removeEventListener("connect", this.#plugged);
    navigator.serial.removeEventListener("disconnect", this.#unplugged);
    if (this.state === "ready") this.send({ c: "info", host: "" }, 200).catch(() => {}); // says goodbye
    await new Promise((r) => setTimeout(r, 50));
    this.#lost = this.#port;
    await this.#inTurn(() => this.#detach());
  }
}
