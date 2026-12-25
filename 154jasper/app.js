import * as api from "./api.js";
import { adminView } from "./admin.js";
import { controlView } from "./control.js";
import { TURNSTILE_SITE_KEY } from "./config.js";
import { focusHeading, h, heading, icon, swap } from "./dom.js";

const app = document.getElementById("app");

const PROBLEMS = {
  door_offline: ["The door is offline", "It can't be reached right now. Try again in a minute, or call someone inside."],
  press_failed: ["That didn't work", "The buzzer didn't respond, so the door is still locked. Try again."],
  unconfirmed: ["Try the door", "We couldn't confirm that it opened, but it may have. Give it a push first."],
  busy: ["One moment", "Someone else is opening the door right now. Try again in a few seconds."],
  network: ["No connection", "We couldn't reach the server. Check your internet and try again."],
  unauthorized: ["Passkey not recognized", "This passkey isn't set up for this door. Ask the owner for an invite link."],
  owner_only: ["Owners only", "This page is only for the door's owner."],
  device_failed: ["The door device couldn't do that", "Try again in a moment."],
  passkey_cancelled: ["Face ID didn't finish", "It was cancelled, or this phone has no passkey for the door yet. Try again, or ask the owner for an invite link."],
  no_passkey_support: ["Passkeys aren't available", "Open this page in Safari or Chrome instead of inside another app."],
};
export const problem = (err) => PROBLEMS[err?.code] ?? ["Something went wrong", "Try again in a moment."];

// ---- Door status, shared by every screen ----

let online = null;
async function refreshStatus() {
  if (document.hidden) return;
  try { online = (await api.status()).online; } catch { online = false; }
  paintStatus();
}
function paintStatus() {
  for (const el of document.querySelectorAll(".pill")) {
    el.dataset.online = online === null ? "" : online ? "yes" : "no";
    el.textContent = online === null ? "Checking" : online ? "Online" : "Offline";
  }
}
const statusPill = () => h("div", { class: "pill", role: "status", "aria-label": "Door status" }, "Checking");

// ---- Turnstile ----

let turnstileScript;
function loadTurnstile() {
  turnstileScript ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.onload = () => resolve(window.turnstile);
    s.onerror = () => { turnstileScript = undefined; s.remove(); reject(new Error("turnstile")); };
    document.head.append(s);
  });
  return turnstileScript;
}

/** A bot check that stays invisible unless Cloudflare wants a click. */
function botCheck(host) {
  let widget, token = null, waiting = [];
  const settle = (value) => { token = value; if (value) waiting.splice(0).forEach((fn) => fn(value)); };
  const start = async () => {
    const turnstile = await loadTurnstile();
    if (widget !== undefined || !host.isConnected) return;
    widget = turnstile.render(host, {
      sitekey: TURNSTILE_SITE_KEY, theme: "dark", appearance: "interaction-only",
      callback: settle, "expired-callback": () => settle(null),
    });
  };
  if (TURNSTILE_SITE_KEY) start().catch(() => {});
  return {
    /** Resolves with a fresh token, or null if none arrives in time. Tokens work once. */
    async take() {
      if (!TURNSTILE_SITE_KEY) return null;
      if (widget === undefined) start().catch(() => {});
      const t = token ?? await new Promise((resolve) => {
        waiting.push(resolve);
        setTimeout(() => resolve(null), 30000);
      });
      token = null;
      return t;
    },
    reset() { token = null; if (widget !== undefined) window.turnstile.reset(widget); },
    remove() { if (widget !== undefined) window.turnstile.remove(widget); widget = undefined; },
  };
}

// ---- Shared pieces ----

const success = (title, text, button) => h("div", { class: "col gap20 center" },
  h("div", { class: "disc" }, h("div", { class: "halo" }), h("div", { class: "disc-fill pop" }, icon("check", 72, 2.4))),
  h("div", { class: "col gap10 rise" }, heading(title), h("p", { class: "lead" }, text)),
  button);

const trouble = ([title, text], button) => h("div", { class: "col gap20 center", role: "alert" },
  h("div", { class: "disc" }, h("div", { class: "disc-fill warn pop" }, icon("alert", 72, 2))),
  h("div", { class: "col gap10 rise" }, heading(title), h("p", { class: "lead" }, text)),
  button);

// ---- Guest ----

const cleanCode = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);

function guestView({ code: initial = "" } = {}) {
  let code = initial;
  const slot = h("div", { class: "middle stack" });
  const turnstileHost = h("div", { class: "turnstile" });
  const view = h("div", { class: "view" },
    h("header", { class: "bar" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark" }, icon("door", 18)), "Front door"),
      statusPill()),
    slot, turnstileHost,
    h("button", { type: "button", class: "link foot", onclick: () => go("resident") },
      icon("face", 18), "Live here? Unlock with Face ID"));

  let check;
  const showForm = (message = "") => {
    const error = h("p", { class: "error", role: "alert", id: "code-error" });
    const input = h("input", {
      id: "code", class: "code", autocomplete: "one-time-code", autocapitalize: "characters", autocorrect: "off",
      spellcheck: "false", placeholder: "K7Q2MXT4", "aria-describedby": "code-error", enterkeyhint: "go",
      oninput: () => {
        // No maxlength: pasting K7Q2-MXT4 has to survive losing its hyphen.
        const at = cleanCode(input.value.slice(0, input.selectionStart)).length;
        const next = cleanCode(input.value);
        if (next !== input.value) { input.value = next; input.setSelectionRange(at, at); }
        code = next;
        complain("");
      },
    });
    input.value = code;
    const field = h("div", { class: "col gap8" }, h("label", { for: "code", class: "label" }, "Guest code"), input, error);
    const complain = (text) => {
      error.textContent = text;
      input.setAttribute("aria-invalid", String(Boolean(text)));
      if (!text) return;
      field.classList.remove("shake");
      void field.offsetWidth; // restarts the animation
      field.classList.add("shake");
    };
    const submit = h("button", { class: "btn primary wide" }, "Open door");
    const form = h("form", {
      class: "col gap20 rise", novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        if (submit.disabled) return;
        if (code.length < 8) return complain("Enter all 8 characters of your code.");
        submit.disabled = true;
        submit.textContent = "One second…";
        const token = await check.take();
        if (!view.isConnected) return;
        if (!token) {
          submit.disabled = false;
          submit.textContent = "Open door";
          return complain("The security check didn't load. Refresh the page and try again.");
        }
        open(token);
      },
    },
    h("div", { class: "col gap10" }, heading("Enter your guest code"), h("p", { class: "lead" }, "Your host sent it with your invite.")),
    field, submit);
    swap(slot, form);
    if (message) complain(message);
  };

  const open = async (token) => {
    const waiting = h("div", { class: "col center gap20 rise", role: "status" },
      h("div", { class: "disc" }, h("div", { class: "spinner" }), icon("door", 56, 1.5)),
      h("p", { class: "big" }, "Opening the door…"));
    swap(slot, waiting);
    try {
      await api.guestOpen(code, token);
      swap(slot, success("Buzzing now", "Push the door to come in.",
        h("button", { type: "button", class: "btn", onclick: () => { code = ""; showForm(); } }, "Done")));
      focusHeading(slot.lastElementChild);
    } catch (err) {
      if (err.code === "invalid_code") showForm("That code didn't work. It may have expired. Check with your host.");
      else if (err.code === "bot_check_failed") showForm("The security check didn't pass. Try once more.");
      else {
        swap(slot, trouble(problem(err),
          h("button", { type: "button", class: "btn", onclick: () => showForm() }, "Try again")));
        focusHeading(slot.lastElementChild);
      }
    }
    check.reset();
    refreshStatus();
  };

  showForm();
  return { el: view, mounted: () => { check = botCheck(turnstileHost); }, unmount: () => check?.remove() };
}

// ---- Resident ----

function residentView() {
  const COPY = {
    idle: ["Welcome home", "Use Face ID to open the front door.", "Unlock with Face ID"],
    scanning: ["Checking it’s you", "Look at your phone.", "Waiting for Face ID…"],
    opening: ["Opening the door", "Hang on a second.", "Opening…"],
    open: ["Door’s open", "Buzzing now. Head on in.", "Done"],
  };
  let state, timer;
  const words = h("div", { class: "copy stack", role: "status" });
  const cta = h("button", { type: "button", class: "btn wide", onclick: () => act() });
  const view = h("div", { class: "view" },
    h("header", { class: "bar" },
      h("button", { type: "button", class: "link", onclick: () => go("guest") }, icon("back", 18), "Guest code"),
      h("button", { type: "button", class: "link boxed", onclick: () => go("admin", { start: true }) }, icon("pass", 16), "Guest passes")),
    h("div", { class: "middle col center resident-middle" },
      words,
      h("div", { class: "unlock" },
        h("div", { class: "ripple" }), h("div", { class: "ripple second" }), h("div", { class: "ripple fill" }),
        h("button", { type: "button", "aria-label": "Unlock the front door with Face ID", onclick: () => act() },
          icon("face", 92, 1.4, "face"), icon("check", 84, 2.4, "tick"), h("span", { class: "scan" }))),
      cta),
    h("div", { class: "bar center-row" }, statusPill()));

  const set = (next, copy = COPY[next]) => {
    clearTimeout(timer);
    state = next;
    view.dataset.state = next;
    swap(words, h("div", { class: "col gap10 rise" }, heading(copy[0]), h("p", { class: "lead" }, copy[1])));
    cta.textContent = copy[2];
    cta.classList.toggle("primary", next === "idle");
    cta.disabled = next === "scanning" || next === "opening";
  };
  const act = async () => {
    if (state === "open") return set("idle");
    if (state !== "idle") return;
    set("scanning");
    try {
      await api.residentOpen(() => set("opening"));
      set("open");
      timer = setTimeout(() => set("idle"), 7000);
    } catch (err) {
      set("idle", [...problem(err), "Try again"]);
    }
    refreshStatus();
  };
  set("idle");
  return { el: view, unmount: () => clearTimeout(timer) };
}

// ---- Setup and invite links ----

function registerView({ token, kind }) {
  const slot = h("div", { class: "middle stack" });
  const view = h("div", { class: "view" },
    h("header", { class: "bar" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark" }, icon("door", 18)), "Front door")),
    slot);
  const setup = kind === "setup";
  const error = h("p", { class: "error", role: "alert" });
  const name = h("input", { id: "name", maxlength: "40", autocomplete: "given-name", placeholder: "Your name" });
  const button = h("button", { class: "btn primary wide" }, "Set up Face ID");
  const form = h("form", {
    class: "col gap20 rise", novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      error.textContent = "";
      if (setup && !name.value.trim()) { error.textContent = "Add your name first."; return name.focus(); }
      button.disabled = true;
      button.textContent = "Waiting for Face ID…";
      try {
        await api.register(token, setup ? name.value.trim() : undefined);
        swap(slot, success("You’re all set", "This phone can open the front door now.",
          h("button", { type: "button", class: "btn primary", onclick: () => go("resident") }, "Go to the door")));
        focusHeading(slot.lastElementChild);
      } catch (err) {
        error.textContent = err.code === "unauthorized" ? "This link has expired or was already used. Ask for a new one."
          : err.code === "passkey_cancelled" ? "Face ID didn't finish. Try again."
          : problem(err).join(". ").replace("..", ".");
        button.disabled = false;
        button.textContent = "Set up Face ID";
      }
    },
  },
  h("div", { class: "col gap10" }, heading(setup ? "Set up the front door" : "Welcome home"),
    h("p", { class: "lead" }, setup ? "You'll be the owner. You can invite roommates afterwards."
      : "Create a passkey on this phone, and Face ID will open the front door.")),
  setup && h("div", { class: "col gap8" }, h("label", { for: "name", class: "label" }, "Your name"), name),
  error, button);
  swap(slot, form);
  return { el: view };
}

// ---- Navigation ----

const VIEWS = { guest: guestView, resident: residentView, admin: adminView, control: controlView, register: registerView };
let current;

function render(name, props) {
  current?.unmount?.();
  current = VIEWS[name](props);
  swap(app, current.el);
  current.mounted?.();
  paintStatus();
  window.scrollTo(0, 0);
}

export function go(name, props) {
  history.pushState(null, "", name === "guest" ? location.pathname : `#${name}`);
  render(name, props);
}

/** Codes and tokens arrive in the fragment, which never reaches a server. Clear them from the address bar at once. */
function route() {
  const hash = location.hash.slice(1);
  const [key, value = ""] = hash.split("=", 2);
  if (["c", "setup", "invite"].includes(key) && value) {
    history.replaceState(null, "", location.pathname);
    return key === "c" ? render("guest", { code: cleanCode(value) }) : render("register", { token: value, kind: key });
  }
  render(["resident", "admin", "control"].includes(hash) ? hash : "guest");
}

// Pages can't send frame-ancestors, so refuse to run inside someone else's frame.
if (window.top === window.self) {
  window.addEventListener("popstate", route); // back, forward, and links opened in this tab
  document.addEventListener("visibilitychange", refreshStatus);
  setInterval(refreshStatus, 20000);
  route();
  refreshStatus();
}
