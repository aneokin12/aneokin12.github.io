import * as api from "./api.js";
import { go, problem } from "./app.js";
import { clear, h, heading, icon, swap, twoTap } from "./dom.js";
import { flashAtom } from "./flash.js";
import { UsbLink } from "./usb.js";

const POLL = 5000;
const SWITCH_LIMIT = 150000; // 45 s trying the new network, then time to get back on the old one

const WIFI_ERRORS = {
  password: "The password for {new} was wrong.",
  not_found: "{new} wasn't found. The Atom only sees 2.4 GHz networks.",
  no_internet: "{new} connected, but the door's server couldn't be reached through it.",
  failed: "The door couldn't join {new}.",
};
const BOT_ERRORS = {
  ble_connect: "Couldn't reach the Bot. Move the Atom closer, and close the SwitchBot app.",
  ble_write: "The Bot didn't accept the press. Try again.",
  ble_status: "The Bot refused. Check its password, and that it's in Press mode.",
  no_reply: "The Bot didn't confirm it, but it may have pressed.",
};
const RESETS = {
  power: "Power was connected", restart: "Restarted on request", crash: "Software crash",
  frozen: "It froze and recovered", "low power": "Power dipped. Try another USB adapter.", unknown: "Unknown",
};

function ago(seconds) {
  if (seconds < 60) return "just now";
  return `${span(seconds)} ago`;
}
function span(seconds) {
  const m = Math.floor(seconds / 60);
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  if (m < 1440) return `${Math.floor(m / 60)} h ${m % 60} min`;
  const d = Math.floor(m / 1440);
  return `${d} ${d === 1 ? "day" : "days"}`;
}
function signal(rssi) {
  const level = rssi >= -60 ? 4 : rssi >= -67 ? 3 : rssi >= -75 ? 2 : 1;
  const words = ["", "Weak", "Fair", "Good", "Strong"][level];
  return h("span", { class: "signal", "data-level": level, role: "img", "aria-label": `${words} signal` },
    h("i"), h("i"), h("i"), h("i"));
}

export function controlView({ start = false } = {}) {
  let state = null;
  let timer, closed = false, paint = () => {};
  let lastUsbInfo = null;
  const usb = new UsbLink(() => { lastUsbInfo = usb.info ?? lastUsbInfo; paint(); });
  const body = h("div", { class: "stack" });
  const view = h("div", { class: "view admin control" },
    h("header", { class: "bar" },
      h("button", { type: "button", class: "link", onclick: () => go("admin") }, icon("back", 18), "Guest passes")),
    body);

  const showSignIn = (message = "Only the door's owner can open this page.") => {
    clearInterval(timer);
    paint = () => {};
    const text = h("p", { class: "lead", role: "status" }, message);
    const button = h("button", { type: "button", class: "btn primary wide", onclick: () => signIn() }, "Continue with Face ID");
    const signIn = async () => {
      button.disabled = true;
      button.textContent = "Waiting for Face ID…";
      try {
        await api.signInToControl();
        await showPanel();
      } catch (err) {
        text.textContent = problem(err)[1];
        button.disabled = false;
        button.textContent = "Continue with Face ID";
      }
    };
    swap(body, h("div", { class: "col gap20 rise narrow" }, heading("Control"), text, button,
      h("p", { class: "small" }, "On a computer, choose “iPhone, iPad or Android device” and scan the code to use Face ID on your phone.")));
    return signIn;
  };

  // ---- Reaching the device ----

  /** USB when it's plugged in here, otherwise the internet. */
  const route = () => (usb.state === "ready" ? "usb" : state?.online ? "internet" : null);
  /** The freshest details we have, even if the device is offline. */
  const details = () => {
    if (usb.state === "ready") return usb.info;
    // The server hasn't heard about changes made over USB until the device is back online.
    return (state?.online ? state.info : lastUsbInfo ?? state?.info) ?? null;
  };

  const failed = (err, words = {}) => {
    if (err.code === "unauthorized") {
      api.signOutOfControl();
      showSignIn("Your session ended. Sign in again to continue.");
      return "";
    }
    if (words[err.detail]) return words[err.detail];
    if (err.code === "busy") return "The door device is busy. Try again in a few seconds.";
    if (err.code === "unconfirmed") return "The door device didn't answer. It may need the newer firmware.";
    if (err.detail === "unsupported") return "The door device needs newer firmware for that.";
    return problem(err).join(". ").replace("..", ".");
  };
  const run = (cmd) => (route() === "usb" ? usb.send(cmd) : api.control.command(cmd));

  const refresh = async () => {
    try {
      state = await api.control.state();
      paint();
    } catch (err) {
      if (err.code === "unauthorized") failed(err);
    }
  };

  // ---- Panel ----

  const showPanel = async () => {
    state = await api.control.state();
    if (closed) return;
    const needsDevice = []; // buttons that make no sense while it can't be reached

    const button = (label, action, cls = "ghost") => {
      const b = h("button", { type: "button", class: `btn compact ${cls}`, onclick: () => action(b) }, label);
      needsDevice.push(b);
      return b;
    };
    const message = () => h("p", { class: "result", role: "status" });
    const say = (el, text, tone = "") => { el.textContent = text; el.dataset.tone = tone; };
    /** Runs an action with the button showing progress, and errors landing in `out`. */
    const working = async (b, label, out, action, words) => {
      const before = b.textContent;
      b.disabled = true;
      b.dataset.busy = "yes";
      b.textContent = label;
      say(out, "");
      try {
        await action();
      } catch (err) {
        say(out, failed(err, words), "bad");
      } finally {
        delete b.dataset.busy;
        b.textContent = before;
        paint();
      }
    };
    const card = (title, ...children) => h("section", { class: "card col gap10" }, h("h2", {}, title), ...children);
    const facts = () => h("dl", { class: "facts" });
    const setFacts = (dl, rows) => dl.replaceChildren(...rows.filter(Boolean).flatMap(([k, ...v]) => [h("dt", {}, k), h("dd", {}, ...v)]));

    // ---- Overview ----

    const lamp = h("span", { class: "lamp" });
    const headline = h("p", { class: "big" });
    const subline = h("p", { class: "small" });
    const warnings = h("ul", { class: "warnings" });
    const overview = h("section", { class: "card col gap10 overview", role: "status" },
      h("div", { class: "row-plain" }, lamp, h("div", { class: "grow col" }, headline, subline)), warnings);

    const paintOverview = (info) => {
      const plugged = usb.state === "ready";
      lamp.dataset.on = state.online ? "yes" : plugged ? "part" : "no";
      headline.textContent = state.online ? "Online" : plugged ? "Connected by USB only" : "Offline";
      const now = Date.now();
      subline.textContent = state.online
        ? `Connected for ${span((now - state.connectedAt) / 1000)}`
        : state.lastSeenAt ? `Last seen ${ago((now - state.lastSeenAt) / 1000)}` : "It has never connected.";
      const w = [];
      if (state.online && !state.info) w.push("The Atom has older firmware. Flash the new one once to use this page. Opening the door still works.");
      if (!state.online && !plugged) {
        w.push(info?.ssid ? `Its Wi-Fi was ${info.ssid}. If that changed, plug the Atom into your computer and set the new one there.`
          : "Check that it has power. You can also plug it into your computer and set it up there.");
      }
      if (plugged && info.ready === false) w.push("It has no server settings yet. Run npm run configure, then flash it again.");
      if (info?.wifi && info.rssi < -75) w.push("Its Wi-Fi signal is weak. Move it or the router closer.");
      if (["crash", "frozen", "low power"].includes(info?.reset)) w.push(`Last restart: ${RESETS[info.reset]}`);
      if (info?.minHeap < 15000) w.push("It has run very low on memory. A restart usually helps.");
      if (info?.bot && !info.botPw) w.push("Your SwitchBot has no password, so anyone within Bluetooth range can press it. Set one in the SwitchBot app, then save it here.");
      warnings.replaceChildren(...w.map((t) => h("li", {}, t)));
    };

    // ---- USB ----

    const usbText = h("p", { class: "lead" });
    const usbResult = message();
    const computer = h("input", { id: "computer", maxlength: "40", autocomplete: "off" });
    computer.value = usb.computer ?? "Alienware";
    const nameField = h("div", { class: "col gap8" }, h("label", { for: "computer", class: "label" }, "This computer's name"), computer);
    const connect = h("button", {
      type: "button", class: "btn primary compact",
      onclick: async () => {
        say(usbResult, "");
        if (usb.state === "in_use" || usb.state === "silent") return usb.retry();
        try {
          await usb.pair(computer.value.trim() || "Alienware");
        } catch (err) {
          if (err.name !== "NotFoundError") say(usbResult, "The browser couldn't open that port.", "bad"); // NotFoundError = closed the picker
        }
      },
    }, "Connect");
    const usbLamp = h("span", { class: "lamp" });
    const usbCard = h("section", { class: "card col gap10" },
      h("div", { class: "row-plain" }, icon("usb", 20), h("h2", { class: "grow" }, "USB"), usbLamp),
      usbText, nameField, connect, usbResult);

    const paintUsb = () => {
      const here = usb.computer ?? "this computer";
      const elsewhere = state.online && state.info?.usb;
      const text = {
        unsupported: elsewhere ? `Plugged into ${elsewhere}.`
          : "Not plugged into a computer that has this page open. To detect it, open this page in Chrome or Edge on your Alienware.",
        unpaired: "Plug the Atom in, then connect it once. After that, this page notices by itself.",
        unplugged: `Not plugged into ${here}. If it is, press Connect.`,
        opening: `Plugged into ${here}. Waiting for it to answer…`,
        in_use: `Plugged into ${here}, but another program is using it. Close the serial monitor, then try again.`,
        silent: `Something is plugged into ${here}, but it isn't answering. The Atom may need the new firmware.`,
        flashing: `Plugged into ${here}. Flashing it now…`,
        ready: `Plugged into ${here}. Changes on this page go through the cable.`,
      }[usb.state];
      if (usbText.textContent !== text) usbText.textContent = text;
      usbLamp.dataset.on = usb.state === "ready" || (usb.state === "unsupported" && elsewhere) ? "yes"
        : ["opening", "in_use", "silent", "flashing"].includes(usb.state) ? "part" : "idle";
      nameField.hidden = usb.state !== "unpaired";
      connect.hidden = ["unsupported", "opening", "ready", "flashing"].includes(usb.state);
      connect.textContent = usb.state === "in_use" || usb.state === "silent" ? "Try again" : "Connect";
    };

    // ---- Wi-Fi ----

    const wifiFacts = facts();
    const wifiSlot = h("div", { class: "stack" });
    const wifiResult = message();
    let switching = false;

    const watchSwitch = async (ssid, before, oldSsid) => {
      switching = true;
      paint();
      const began = Date.now();
      say(wifiResult, `Trying ${ssid}. The door can't be opened from the app for up to a minute…`, "busy");
      await new Promise((r) => setTimeout(r, 2500)); // until the device has dropped the old network
      while (!closed && Date.now() - began < SWITCH_LIMIT) {
        await refresh();
        if (!api.controlSignedIn()) break;
        const trial = details()?.trial;
        // Over the internet, wait for a report newer than the change itself.
        if (trial?.ssid === ssid && (usb.state === "ready" || state.infoAt !== before)) {
          switching = false;
          if (trial.ok) say(wifiResult, `Done. The door is on ${ssid}${details().server || state.online ? "" : ", but it hasn't reached its server yet"}.`, "good");
          else say(wifiResult, `${(WIFI_ERRORS[trial.err] ?? WIFI_ERRORS.failed).replace("{new}", ssid)} It went back to ${oldSsid || "how it was"}.`, "bad");
          paint();
          return trial.ok;
        }
        await new Promise((r) => setTimeout(r, 2500));
      }
      switching = false;
      say(wifiResult, "No word from the door yet. It goes back to the old network by itself. If it stays offline, plug it into your computer.", "bad");
      paint();
      return false;
    };

    const askPassword = (net) => {
      const other = !net;
      const ssid = h("input", { id: "ssid", maxlength: "32", autocomplete: "off", autocapitalize: "none", spellcheck: "false" });
      const password = h("input", { id: "wifi-password", type: "password", maxlength: "63", autocomplete: "off", autocapitalize: "none", spellcheck: "false",
        oninput: () => { error.textContent = ""; } });
      const reveal = h("button", {
        type: "button", class: "link", "aria-pressed": "false",
        onclick: () => {
          const show = password.type === "password";
          password.type = show ? "text" : "password";
          reveal.textContent = show ? "Hide" : "Show";
          reveal.setAttribute("aria-pressed", String(show));
        },
      }, "Show");
      const error = h("p", { class: "error", role: "alert" });
      const submit = h("button", { class: "btn primary compact" }, "Switch");
      const form = h("form", {
        class: "col gap10 rise", novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          const name = other ? ssid.value : net.ssid;
          if (!name || new TextEncoder().encode(name).length > 32) { error.textContent = "Enter the network's name."; return ssid.focus(); }
          const open = net?.open || (other && !password.value);
          if (!open && password.value.length < 8) { error.textContent = "Wi-Fi passwords have at least 8 characters."; return password.focus(); }
          submit.disabled = true;
          const before = state.infoAt;
          const oldSsid = details()?.ssid;
          try {
            await run({ c: "wifi", ssid: name, password: open ? "" : password.value });
          } catch (err) {
            submit.disabled = false;
            error.textContent = failed(err);
            return;
          }
          password.value = "";
          clear(wifiSlot);
          watchSwitch(name, before, oldSsid);
        },
      },
      other ? h("div", { class: "col gap8" }, h("label", { for: "ssid", class: "label" }, "Network name (2.4 GHz)"), ssid)
        : h("p", { class: "strong" }, net.ssid),
      !net?.open && h("div", { class: "col gap8" },
        h("div", { class: "row-plain" }, h("label", { for: "wifi-password", class: "label grow" }, other ? "Password (empty if it has none)" : "Password"), reveal), password),
      error,
      h("p", { class: "small" }, "The old network is kept as a backup. If the new one doesn't work, the door goes back by itself."),
      h("div", { class: "choices two" }, submit,
        h("button", { type: "button", class: "btn ghost compact", onclick: () => clear(wifiSlot) }, "Cancel")));
      swap(wifiSlot, form);
      (other ? ssid : net.open ? submit : password).focus();
    };

    const changeWifi = button("Change network", (b) => working(b, "Looking for networks…", wifiResult, async () => {
      const { nets } = await run({ c: "wifi_scan" });
      const current = details()?.ssid;
      swap(wifiSlot, h("div", { class: "col gap8 rise" },
        h("div", { class: "list" },
          nets.map((n) => h("button", { type: "button", class: "row pick", disabled: Boolean(n.login), onclick: () => askPassword(n) },
            h("span", { class: "grow" }, n.ssid, n.ssid === current && h("span", { class: "small" }, " · current"),
              n.login && h("span", { class: "small" }, " · needs a username, not supported"), n.open && h("span", { class: "small" }, " · no password")),
            signal(n.rssi))),
          h("button", { type: "button", class: "row pick", onclick: () => askPassword(null) }, h("span", { class: "grow" }, "Another network…"))),
        h("button", { type: "button", class: "btn ghost compact", onclick: () => clear(wifiSlot) }, "Cancel")));
    }));
    const wifiCard = card("Wi-Fi", wifiFacts, changeWifi, wifiSlot, wifiResult);

    // ---- Flash ----

    const flashWifi = h("input", { id: "flash-ssid", maxlength: "32", autocomplete: "off", autocapitalize: "none", spellcheck: "false" });
    const flashWifiPw = h("input", { id: "flash-wifi-password", type: "password", maxlength: "63", autocomplete: "off" });
    const flashBotPw = h("input", { id: "flash-bot-password", type: "password", maxlength: "20", autocomplete: "off" });
    const flashButton = h("button", { class: "btn primary compact" }, "Flash to Atom");
    const flashBar = h("progress", { max: "100", value: "0", hidden: true, "aria-label": "Flashing" });
    const flashResult = message();
    const keepOpen = (e) => e.preventDefault(); // asks before closing the tab halfway through
    let flashing = false;
    const field = (label, input) => h("div", { class: "col gap8" }, h("label", { for: input.id, class: "label" }, label), input);

    const flash = async () => {
      const ssid = flashWifi.value, wifiPw = flashWifiPw.value, botPw = flashBotPw.value;
      const bad = (text, input) => { say(flashResult, text, "bad"); input.focus(); };
      if (new TextEncoder().encode(ssid).length > 32) return bad("That network name is too long.", flashWifi);
      if (!ssid && wifiPw) return bad("Enter the network's name too.", flashWifi);
      if (ssid && wifiPw && wifiPw.length < 8) return bad("Wi-Fi passwords have at least 8 characters.", flashWifiPw);
      if (!/^[\x20-\x7e]*$/.test(botPw)) return bad("Use plain letters, numbers and symbols in the Bot password.", flashBotPw);

      flashing = true;
      window.addEventListener("beforeunload", keepOpen);
      flashBar.value = 0;
      flashBar.hidden = false;
      say(flashResult, "Connecting. Keep the cable plugged in and this page open…", "busy");
      paint();
      try {
        await usb.flash((port) => flashAtom(port, (percent) => {
          flashBar.value = percent;
          say(flashResult, `Flashing, ${percent}%. Keep the cable plugged in and this page open…`, "busy");
        }));
      } catch (err) {
        say(flashResult, err.code === "download" ? "The firmware didn't download properly, so nothing was changed. Refresh the page and try again."
          : "Flashing didn't finish. Unplug the Atom, plug it back in, and try again. If it still fails, use the setup script.", "bad");
        return;
      } finally {
        flashing = false;
        flashBar.hidden = true;
        window.removeEventListener("beforeunload", keepOpen);
        paint();
      }
      if (usb.state !== "ready") return say(flashResult, "Flashed, but the Atom isn't answering yet. Unplug it and plug it back in.", "bad");

      // The firmware file is the same for everyone. Settings go over the cable afterwards, straight into the Atom.
      const problems = [];
      if (usb.info.ready === false) problems.push("It has no server secrets yet, so run the setup script once.");
      if (botPw) {
        if (!usb.info.bot) problems.push("The Bot password wasn't saved, because no Bot is chosen yet. Use Find nearby.");
        else {
          try { await usb.send({ c: "bot", mac: usb.info.bot, password: botPw }); flashBotPw.value = ""; }
          catch (err) { problems.push(`The Bot password wasn't saved. ${failed(err)}`); }
        }
      }
      if (ssid) {
        say(flashResult, `Flashed. Joining ${ssid}…`, "busy");
        try {
          const before = state.infoAt, old = usb.info?.ssid;
          await usb.send({ c: "wifi", ssid, password: wifiPw });
          if (await watchSwitch(ssid, before, old)) { flashWifi.value = ""; flashWifiPw.value = ""; }
          else problems.push(wifiResult.textContent);
        } catch (err) { problems.push(`The Wi-Fi wasn't changed. ${failed(err)}`); }
      }
      say(flashResult, problems.length ? `Flashed. ${problems.join(" ")}` : `Done. The Atom is running firmware ${usb.info?.v ?? ""}. You can unplug it and move it to the wall.`,
        problems.length ? "bad" : "good");
    };
    const flashCard = h("section", { class: "card" }, h("form", {
      class: "col gap10", novalidate: true, onsubmit: (e) => { e.preventDefault(); if (!flashing && usb.canFlash) flash(); },
    }, h("h2", {}, "Flash to Atom"),
    h("p", { class: "lead" }, "Installs the latest firmware over USB. The Atom keeps its settings, so fill in only what should change."),
    field("Wi-Fi name (2.4 GHz)", flashWifi), field("Wi-Fi password", flashWifiPw), field("Bot password", flashBotPw),
    flashButton, flashBar, flashResult));

    const paintFlash = () => {
      flashCard.hidden = usb.state === "unsupported";
      const ready = usb.canFlash && !flashing && !switching;
      flashButton.disabled = !ready;
      flashButton.textContent = flashing ? "Flashing…" : ready || switching ? "Flash to Atom" : "Plug in the Atom first";
    };

    // ---- SwitchBot ----

    const botFacts = facts();
    const botSlot = h("div", { class: "stack" });
    const botResult = message();
    const askBot = (mac) => {
      const password = h("input", { id: "bot-password", type: "password", maxlength: "20", autocomplete: "off" });
      const error = h("p", { class: "error", role: "alert" });
      const submit = h("button", { class: "btn primary compact" }, "Save");
      swap(botSlot, h("form", {
        class: "col gap10 rise", novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          submit.disabled = true;
          try {
            await run({ c: "bot", mac, ...(password.value ? { password: password.value } : {}) });
            clear(botSlot);
            say(botResult, "Saved.", "good");
            if (route() === "internet") await run({ c: "info" });
            refresh();
          } catch (err) {
            submit.disabled = false;
            error.textContent = failed(err);
          }
        },
      },
      h("p", { class: "strong mono" }, mac),
      h("div", { class: "col gap8" }, h("label", { for: "bot-password", class: "label" }, "Bot password (empty keeps the saved one)"), password),
      error,
      h("div", { class: "choices two" }, submit,
        h("button", { type: "button", class: "btn ghost compact", onclick: () => clear(botSlot) }, "Cancel"))));
      password.focus();
    };
    const findBots = button("Find nearby", (b) => working(b, "Looking, 8 seconds…", botResult, async () => {
      const bots = (await run({ c: "bot_scan" })).bots.sort((x, y) => y.rssi - x.rssi);
      if (!bots.length) return say(botResult, "None found. Move the Atom closer, and close the SwitchBot app.", "bad");
      swap(botSlot, h("div", { class: "list rise" }, bots.map((x) => h("button", { type: "button", class: "row pick", onclick: () => askBot(x.mac) },
        h("span", { class: "grow mono" }, x.mac, h("span", { class: "small" }, x.mac === details()?.bot ? " · in use" : x.bot ? "" : " · not a Bot")),
        signal(x.rssi)))));
    }));
    const testPress = button("Test press", (b) => working(b, "Pressing…", botResult, async () => {
      await run({ c: "press" });
      say(botResult, "Pressed.", "good");
    }, BOT_ERRORS));
    const botCard = card("SwitchBot", botFacts, h("div", { class: "choices two" }, findBots, testPress), botSlot, botResult);

    // ---- Guest codes ----

    const guestText = h("p", { class: "lead" });
    const guestResult = message();
    const guestToggle = h("button", {
      type: "button", class: "switch", role: "switch", "aria-label": "Guest codes",
      onclick: () => working(guestToggle, "", guestResult, async () => {
        await api.control.pauseGuests(!state.guestsPaused);
        await refresh();
      }),
    });
    const guestCard = h("section", { class: "card col gap10" },
      h("div", { class: "row-plain" }, h("h2", { class: "grow" }, "Guest codes"), guestToggle), guestText, guestResult);

    // ---- Device ----

    const deviceFacts = facts();
    const deviceResult = message();
    const restart = twoTap("Restart", "Restart the door device", async () => {
      say(deviceResult, "");
      try {
        await run({ c: "restart" });
        say(deviceResult, "Restarting. It should be back in about 15 seconds.", "good");
      } catch (err) { say(deviceResult, failed(err), "bad"); }
    });
    needsDevice.push(restart);
    const deviceCard = card("Atom Lite", deviceFacts,
      h("div", { class: "choices two" },
        button("Blink its light", (b) => working(b, "Blinking…", deviceResult, async () => {
          await run({ c: "identify" });
          say(deviceResult, "It's flashing white for 3 seconds.");
        })), restart),
      deviceResult);

    // ---- Painting ----

    paint = () => {
      const info = details();
      const live = route() !== null;
      paintOverview(info);
      paintUsb();
      paintFlash();
      setFacts(wifiFacts, info ? [
        [info.wifi && live ? "Connected to" : "Saved network", info.ssid || "None"],
        info.wifi && live && ["Signal", signal(info.rssi), ` ${info.rssi} dBm`],
        info.wifi && live && ["Address", info.ip],
        info.backup && ["Backup", info.backup],
      ] : [["Network", "Not known yet"]]);
      setFacts(botFacts, info ? [
        ["Address", h("span", { class: "mono" }, info.bot || "Not chosen yet")],
        ["Password", info.botPw ? "Set" : "Not set"],
        live && info.press && ["Last press", `${info.press.ok ? "Worked" : "Failed"}, ${ago(info.press.ago)}`],
      ] : [["Bot", "Not known yet"]]);
      setFacts(deviceFacts, info ? [
        ["Firmware", info.v],
        live && ["Running for", span(info.up)],
        ["Last start", RESETS[info.reset] ?? RESETS.unknown],
        live && ["Free memory", `${Math.round(info.heap / 1024)} KB`],
      ] : [["Details", "Not known yet"]]);
      guestToggle.setAttribute("aria-checked", String(!state.guestsPaused));
      guestToggle.disabled = Boolean(guestToggle.dataset.busy);
      guestText.textContent = state.guestsPaused
        ? "Paused. No guest code opens the door. Face ID still works."
        : "On. Active guest passes open the door.";
      for (const b of needsDevice) if (!b.dataset.busy) b.disabled = !live || !info || switching;
      testPress.hidden = usb.state !== "ready";
    };

    // Old details may be minutes old. Ask once, and let older firmware ignore it.
    paint();
    swap(body, h("div", { class: "col panel rise" }, heading("Control"),
      h("div", { class: "cards" }, overview, usbCard, wifiCard, botCard, guestCard, deviceCard, flashCard)));
    usb.start();
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden && !switching) refresh(); }, POLL);
    if (state.online && state.info) api.control.command({ c: "info" }).then(refresh, () => {});
  };

  if (api.controlSignedIn()) showPanel().catch(() => showSignIn());
  else {
    const signIn = showSignIn();
    if (start) signIn();
  }
  return { el: view, unmount: () => { closed = true; clearInterval(timer); usb.stop(); } };
}
