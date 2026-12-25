import * as api from "./api.js";
import { go, problem } from "./app.js";
import { clear, h, heading, icon, swap, twoTap } from "./dom.js";

const TZ = "America/Los_Angeles"; // the door's clock, whatever the phone's is
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const fmt = (opts) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts });
const clock = fmt({ hour: "numeric", minute: "2-digit" });
const day = fmt({ month: "short", day: "numeric" });
const weekday = fmt({ weekday: "short", month: "short", day: "numeric" });

const BASE = `${location.origin}${location.pathname}`;

function hour(hhmm) {
  const [hh, mm] = hhmm.split(":").map(Number);
  return `${hh % 12 || 12}${mm ? `:${String(mm).padStart(2, "0")}` : ""} ${hh < 12 ? "AM" : "PM"}`;
}
function validity(p) {
  if (p.schedule) return `${DAYS[p.schedule.weekday]}s ${hour(p.schedule.start)}–${hour(p.schedule.end)}`;
  const left = p.expiresAt - Date.now();
  if (left <= 60 * 60000) return `Expires in ${Math.max(1, Math.round(left / 60000))} min`;
  const last = p.expiresAt - 1000;
  if (day.format(last) === day.format(Date.now())) return `Until ${clock.format(last)} tonight`;
  return `Until ${weekday.format(last)}, ${clock.format(last)}`;
}
function opens(p) {
  if (p.maxUses === null) return "Unlimited";
  const left = p.maxUses - p.uses;
  if (p.uses) return `${left} of ${p.maxUses} opens left`;
  return left === 1 ? "1 open left" : `${left} opens left`;
}

const RESULTS = {
  door_offline: "door was offline", press_failed: "buzzer didn't respond", unconfirmed: "not confirmed",
};
function describe(a) {
  const failed = a.result && a.result !== "opened" ? RESULTS[a.result] : null;
  switch (a.kind) {
    case "guest_open": return failed ? [`Pass “${a.actor}” · ${failed}`, "bad"] : [`Opened with pass “${a.actor}”`, "good"];
    case "resident_open": return failed ? [`Face ID · ${a.actor} · ${failed}`, "bad"] : [`Opened with Face ID · ${a.actor}`, "good"];
    case "guest_denied": return ["Wrong or inactive code", "bad"];
    case "lockout": return [a.detail === "everyone" ? "Too many wrong codes · guest codes paused for up to 1 hour"
      : "5 wrong codes · visitor blocked for up to 10 min", "bad"];
    case "pass_created": return [`Pass “${a.detail}” created · ${a.actor}`];
    case "pass_revoked": return [`Pass “${a.detail}” revoked · ${a.actor}`];
    case "invite_created": return [`${a.detail} invited · ${a.actor}`];
    case "resident_added": return [`${a.actor} set up Face ID`];
    case "resident_removed": return [`${a.detail} removed · ${a.actor}`];
    case "guests_paused": return [`Guest codes paused · ${a.actor}`];
    case "guests_resumed": return [`Guest codes back on · ${a.actor}`];
    case "control": return [`${{ wifi: "Wi-Fi change started", bot: "SwitchBot changed", restart: "Door device restarted" }[a.detail] ?? "Control"} · ${a.actor}`];
    case "device_replaced": return ["Door device reconnected"];
    default: return [a.kind];
  }
}

function copyButton(text) {
  const b = h("button", {
    type: "button", class: "btn primary compact",
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = "Link copied";
      } catch {
        b.textContent = "Select it above";
      }
      setTimeout(() => { b.textContent = "Copy link"; }, 2500);
    },
  }, "Copy link");
  return b;
}

/** A set of pill buttons where one is always on. */
function choices(cls, options, initial, onpick) {
  const buttons = options.map(({ label, value, name }) => h("button", {
    type: "button", class: "choice", "aria-label": name, onclick: () => { pick(value); onpick?.(value); },
  }, label));
  const group = h("div", { class: `choices ${cls}`, role: "group" }, buttons);
  const pick = (value) => {
    group.value = value;
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(options[i].value === value)));
  };
  pick(initial);
  group.pick = pick;
  return group;
}

export function adminView({ start = false } = {}) {
  const body = h("div", { class: "stack admin-body" });
  const controlLink = h("button", { type: "button", class: "link boxed", hidden: true, onclick: () => go("control", { start: true }) },
    icon("chip", 16), "Control");
  const view = h("div", { class: "view admin" },
    h("header", { class: "bar" },
      h("button", { type: "button", class: "link", onclick: () => go("resident") }, icon("back", 18), "Front door"),
      controlLink),
    body);
  let timer;

  // ---- Sign in ----

  const showSignIn = (message = "Only residents can manage passes.") => {
    clearInterval(timer);
    const text = h("p", { class: "lead", role: "status" }, message);
    const button = h("button", { type: "button", class: "btn primary wide", onclick: () => signIn() }, "Continue with Face ID");
    const signIn = async () => {
      button.disabled = true;
      button.textContent = "Waiting for Face ID…";
      try {
        await api.signIn();
        await showPanel();
      } catch (err) {
        text.textContent = problem(err)[1];
        button.disabled = false;
        button.textContent = "Continue with Face ID";
      }
    };
    swap(body, h("div", { class: "col gap20 rise" }, heading("Guest passes"), text, button));
    return signIn;
  };

  /** Runs an admin call. Returns undefined after showing the problem. */
  const attempt = async (fn, onerror) => {
    try {
      return await fn();
    } catch (err) {
      if (err.code === "unauthorized") {
        api.signOut();
        showSignIn("Your session ended. Sign in again to continue.");
      } else onerror(problem(err).join(". "));
    }
  };

  // ---- Panel ----

  const showPanel = async () => {
    let state = await api.admin.state();
    let shown = "";
    const seen = new Set();
    const top = h("div", { class: "stack" });
    const inviteSlot = h("div", { class: "stack" });
    const alert = h("p", { class: "error", role: "alert" });
    const passes = h("section", { class: "col gap10" });
    const activity = h("section", { class: "col gap10" });
    const residents = h("div", { class: "col gap10" });
    const complain = (text) => { alert.textContent = text; };

    const refresh = async () => {
      const next = await attempt(api.admin.state, complain);
      if (next && panel.isConnected) { state = next; paint(); }
    };

    const revokeButton = (p) => twoTap("Revoke", `Revoke pass for ${p.label}`, async () => {
      complain("");
      await attempt(() => api.admin.revokePass(p.id), complain);
      await refresh();
    });

    const paint = () => {
      // Minutes tick down even when the data hasn't changed. Skip repaints that would change nothing.
      const key = JSON.stringify([state, state.passes.map(validity)]);
      if (key === shown) return;
      shown = key;
      passes.replaceChildren(
        h("h2", {}, `Active · ${state.passes.length}`),
        ...(state.guestsPaused ? [h("p", { class: "note" }, "Guest codes are paused, so none of these work right now.")] : []),
        ...state.passes.map((p) => {
          const fresh = !seen.has(p.id);
          seen.add(p.id);
          return h("div", { class: `pass ${fresh ? "rise" : ""}` },
            h("div", { class: "grow col" },
              h("span", { class: "strong" }, p.label),
              h("span", { class: "small" }, `${validity(p)} · ${opens(p)}`),
              h("span", { class: "tail" }, `•••• ${p.tail}`)),
            revokeButton(p));
        }),
        ...(state.passes.length ? [] : [h("p", { class: "empty" }, "No active passes. Make one when someone's coming over.")]));

      const today = day.format(Date.now());
      activity.replaceChildren(
        h("h2", {}, "Recent activity"),
        state.activity.length ? h("div", { class: "list" }, state.activity.map((a) => {
          const [text, tone = ""] = describe(a);
          return h("div", { class: "row" }, h("span", { class: `dot ${tone}` }), h("span", { class: "grow" }, text),
            h("span", { class: "when" }, day.format(a.at) === today ? clock.format(a.at) : day.format(a.at)));
        })) : h("p", { class: "empty" }, "Nothing yet."));

      const owner = state.me.role === "owner";
      residents.replaceChildren(h("div", { class: "list" }, state.residents.map((r) => {
        const me = r.id === state.me.id;
        return h("div", { class: "row" },
          h("div", { class: "avatar", "aria-hidden": "true" }, [...r.name][0]?.toUpperCase() ?? "?"),
          h("div", { class: "grow col" },
            h("span", { class: "strong" }, me ? `${r.name} (you)` : r.name),
            h("span", { class: "small" }, r.pending ? "Invite pending" : r.role === "owner" ? "Owner · Face ID passkey" : "Face ID passkey")),
          owner && !me && h("button", {
            type: "button", class: "btn danger", "aria-label": `${r.pending ? "Cancel invite for" : "Remove"} ${r.name}`,
            onclick: async () => {
              const question = r.pending ? `Cancel ${r.name}'s invite?`
                : `Remove ${r.name}? Their Face ID stops working right away, and so do the passes they made.`;
              if (!window.confirm(question)) return;
              complain("");
              await attempt(() => api.admin.remove(r.id), complain);
              refresh();
            },
          }, r.pending ? "Cancel" : "Remove"));
      })));
    };

    // ---- New pass ----

    const newPass = () => {
      if (top.querySelector("form:not(.leaving)")) return clear(top);
      const label = h("input", { id: "who", maxlength: "40", placeholder: "Dinner guests", autocomplete: "off", oninput: () => complainHere("") });
      const error = h("p", { class: "error", role: "alert" });
      const complainHere = (text) => { error.textContent = text; label.setAttribute("aria-invalid", String(Boolean(text) && !label.value.trim())); };
      const from = h("input", { id: "from", type: "time", value: "09:00" });
      const until = h("input", { id: "until", type: "time", value: "12:00" });
      const weekdays = choices("seven", DAYS.map((d, value) => ({ label: d[0], name: d, value })), new Date().getDay());
      const weekly = h("div", { class: "col gap8 rise", hidden: true },
        h("span", { class: "label" }, "Every week on"), weekdays,
        h("div", { class: "choices two" },
          h("div", { class: "col gap8" }, h("label", { for: "from", class: "label" }, "From"), from),
          h("div", { class: "col gap8" }, h("label", { for: "until", class: "label" }, "Until"), until)));
      const uses = choices("three", [
        { label: "1 open", value: 1 }, { label: "5 opens", value: 5 }, { label: "Unlimited", value: null },
      ], 5);
      const kind = choices("two", [
        { label: "1 hour", value: "hour" }, { label: "Tonight", value: "tonight" },
        { label: "1 week", value: "week" }, { label: "Repeats weekly", value: "weekly" },
      ], "tonight", (value) => {
        weekly.hidden = value !== "weekly";
        if (value === "weekly") uses.pick(null); // opens are counted in total, not per week
      });
      const submit = h("button", { class: "btn primary compact wide" }, "Create pass");
      const form = h("form", {
        class: "card col gap20 rise", novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          const name = label.value.trim();
          if (!name) { complainHere("Add a name so you know who this pass is for."); return label.focus(); }
          const schedule = kind.value === "weekly" ? { weekday: weekdays.value, start: from.value, end: until.value } : undefined;
          if (schedule && !(schedule.start && schedule.start < schedule.end)) return complainHere("The end time has to be after the start time.");
          submit.disabled = true;
          const made = await attempt(() => api.admin.createPass({ label: name, kind: kind.value, maxUses: uses.value, schedule }), complainHere);
          submit.disabled = false;
          if (!made) return;
          await refresh();
          showCode(name, made);
        },
      },
      h("div", { class: "col gap8" }, h("label", { for: "who", class: "label" }, "Who's it for?"), label),
      h("div", { class: "col gap8" }, h("span", { class: "label" }, "Valid for"), kind),
      weekly,
      h("div", { class: "col gap8" }, h("span", { class: "label" }, "Number of opens"), uses),
      error, submit);
      swap(top, form);
      label.focus();
    };

    const linkCard = (title, extra, note, link, slot) => h("div", { class: "card good col pop-soft" },
      h("div", { class: "ready" }, icon("check", 16, 2.4), title), extra,
      h("p", { class: "small" }, note, h("br"), h("span", { class: "url" }, link)),
      h("div", { class: "choices two" }, copyButton(link),
        h("button", { type: "button", class: "btn ghost compact", onclick: () => clear(slot) }, "Done")));

    const showCode = (name, { id, code }) => {
      const p = state.passes.find((x) => x.id === id);
      swap(top, linkCard(`Pass ready for ${name}`,
        h("div", { class: "new-code" }, `${code.slice(0, 4)}-${code.slice(4)}`),
        `${p ? `${validity(p)} · ${opens(p)}. ` : ""}Copy it now, because it won't be shown again.`,
        `${BASE}#c=${code}`, top));
    };

    // ---- Invite ----

    const showInvite = () => {
      const name = h("input", { id: "invitee", maxlength: "40", placeholder: "Their name", autocomplete: "off" });
      const error = h("p", { class: "error", role: "alert" });
      const submit = h("button", { class: "btn primary compact" }, "Create link");
      swap(inviteSlot, h("form", {
        class: "card col gap20 rise", novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          const who = name.value.trim();
          if (!who) { error.textContent = "Add their name first."; return name.focus(); }
          submit.disabled = true;
          const made = await attempt(() => api.admin.invite(who), (t) => { error.textContent = t; });
          submit.disabled = false;
          if (!made) return;
          swap(inviteSlot, linkCard(`Invite ready for ${who}`, null,
            "Works once, within 24 hours. Send it only to them, because it gives full access.", `${BASE}#invite=${made.inviteToken}`, inviteSlot));
          refresh();
        },
      },
      h("div", { class: "col gap8" }, h("label", { for: "invitee", class: "label" }, "Who are you inviting?"), name),
      error,
      h("div", { class: "choices two" }, submit,
        h("button", { type: "button", class: "btn ghost compact", onclick: () => clear(inviteSlot) }, "Cancel"))));
      name.focus();
    };

    const isOwner = state.me.role === "owner";
    const panel = h("div", { class: "col panel rise" },
      h("div", { class: "bar" }, heading("Guest passes"),
        h("button", { type: "button", class: "btn primary compact new", onclick: newPass }, icon("plus", 16, 2.2), "New pass")),
      alert, top, passes, activity,
      h("section", { class: "col gap10" }, h("h2", {}, "Residents"), residents, inviteSlot,
        isOwner && h("button", { type: "button", class: "btn ghost compact wide", onclick: showInvite }, "Invite a roommate"),
        h("p", { class: "small" }, "Roommates join with a one-time invite link and set up their own Face ID passkey. Only residents can see this page.")));
    controlLink.hidden = !isOwner;
    paint();
    swap(body, panel);
    clearInterval(timer);
    timer = setInterval(() => { if (!document.hidden) refresh(); }, 20000);
  };

  if (api.signedIn()) showPanel().catch(() => showSignIn());
  else {
    const signIn = showSignIn();
    if (start) signIn();
  }
  return { el: view, unmount: () => clearInterval(timer) };
}
