const SVG = "http://www.w3.org/2000/svg";

/** h("button", { class: "primary", onclick: fn }, "Open") - text is always textContent, never HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const PATHS = {
  door: ["M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17", "M3 21h18", "M15 12h.01"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  face: ["M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2", "M9 9v1M15 9v1M12 9v4h-1M9.5 16a4 4 0 0 0 5 0"],
  back: ["M15 18l-6-6 6-6"],
  pass: ["M5 7h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2", "M8 7V5h8v2M3 12h18"],
  plus: ["M12 5v14M5 12h14"],
  chip: ["M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2", "M10 2v4M14 2v4M10 18v4M14 18v4M2 10h4M2 14h4M18 10h4M18 14h4"],
  usb: ["M12 22v-5M9 7V2M15 7V2M6 7h12v4a6 6 0 0 1-12 0z"],
  alert: ["M12 7v6", "M12 17h.01"],
};

export function icon(name, size, stroke = 1.8, cls = "") {
  const svg = document.createElementNS(SVG, "svg");
  const attrs = {
    width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": stroke,
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: cls,
  };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const d of PATHS[name]) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

/** Cross-fades a .stack to new content. Both share one grid cell, so nothing jumps. */
export function swap(stack, next) {
  for (const old of [...stack.children]) {
    if (old.classList.contains("leaving")) continue;
    old.classList.add("leaving");
    old.inert = true;
    setTimeout(() => old.remove(), 200);
  }
  stack.append(next);
}

/** Fades out whatever is in a .stack and leaves it empty. */
export function clear(stack) {
  for (const el of stack.children) {
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 200);
  }
}

/** A button that needs a second tap within 3 seconds, so a slip does nothing. */
export function twoTap(label, name, action) {
  let armed;
  const b = h("button", {
    type: "button", class: "btn danger", "aria-label": name,
    onclick: async () => {
      if (!armed) {
        b.textContent = "Tap again";
        armed = setTimeout(() => { armed = undefined; b.textContent = label; }, 3000);
        return;
      }
      clearTimeout(armed);
      armed = undefined;
      b.disabled = true;
      try { await action(); } finally { b.disabled = false; b.textContent = label; }
    },
  }, label);
  return b;
}

/** Puts keyboard and screen reader focus on a result heading. */
export const focusHeading = (root) => root.querySelector("h1")?.focus({ preventScroll: true });
export const heading = (text) => h("h1", { tabindex: "-1" }, text);
