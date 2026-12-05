// The hero scene: a flat vector illustration, animated. A surfer carves along a curling wave while a
// man on a small island plays the ukulele. Every shape has a base colour, a shadow plane and a light
// edge; nothing is outlined.
//
// The characters are small rigs (bones and two-bone reach for knees and elbows) and the wave is a pair
// of Bézier curves, so "x-ray" mode can draw the machinery over the picture: bones, joints, control
// handles, the line the surfer rides, and the time each frame takes.
//
// What never moves (sky, sea, the body of the wave, the island) is painted once per size into two
// cached layers; each frame repaints only what moves.

const C = {
  skyTop: '#9fd3df', skyLow: '#f4ecd9', haze: '#f7e7c4', sun: '#ffd27a', sunGlow: 'rgb(255 210 122 / .45)',
  hillFar: '#9cc3c4', hillNear: '#7fb0b1',
  seaFar: '#6fb6c0', sea: '#2f8ea3', seaDeep: '#1d6a82', streak: 'rgb(255 255 255 / .28)', streakDark: 'rgb(16 70 92 / .2)',
  waveLight: '#7fd0d4', wave: '#2a8aa1', waveDeep: '#1b5f78', barrel: '#164e66', foam: '#fdf9ef', foamShade: '#d9ece8',
  sand: '#f3d6a0', sandLight: '#fbe8c3', sandShade: '#dcb276',
  trunk: '#a8754b', trunkShade: '#87593a', leaf: '#4f9a63', leafLight: '#6fb878', leafShade: '#367a4b', nut: '#7a4d2c',
  coral: '#ff6a45', coralShade: '#d84f2e', navy: '#1e3a52', navyLight: '#2d5574', skin: '#efb48c', skinShade: '#d6946b', hair: '#2a1d18',
  cream: '#fff6e4', wood: '#d4914a', woodShade: '#a86a30', woodDark: '#6e4320', cloud: '#fffaf0', cloudShade: '#e3ecea',
  gull: '#36505f', page: '#fbfaf7',
  fur: '#646d78', furDark: '#3b4149', silver: '#c9d0d7', chestFur: '#f2eee6', shades: '#121417', silverHair: '#d3d7dc',
  xray: '#ff4d2e', xrayDim: 'rgb(255 77 46 / .55)', xrayFog: 'rgb(251 250 247 / .55)',
};
const FPS = 30;

// --- Geometry helpers --------------------------------------------------------------------------------
let rnd = Math.random;
function seed(s) {
  let a = s >>> 0;
  rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function bez([x0, y0], [x1, y1], [x2, y2], [x3, y3], n = 16) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
  }
  return out;
}
const ell = (cx, cy, rx, ry, n = 28, a0 = 0) => Array.from({ length: n }, (_, i) => { const a = a0 + (i / n) * Math.PI * 2; return [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]; });
const chain = (...parts) => parts.flatMap((p, i) => (i ? p.slice(1) : p));
const place = (pts, x, y, k, r = 0) => { const c = Math.cos(r), s = Math.sin(r); return pts.map(([a, b]) => [x + (a * c - b * s) * k, y + (a * s + b * c) * k]); };
const lerp = (a, b, t) => a + (b - a) * t;
const mid = (a, b, t = 0.5) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
// Two-bone reach: where the knee or elbow sits so a limb of lengths l1 + l2 joins a to b. bend picks the side.
function joint([ax, ay], [bx, by], l1, l2, bend = 1) {
  const dx = bx - ax, dy = by - ay, d = Math.min(Math.hypot(dx, dy), l1 + l2 - 0.01);
  const a = Math.acos(Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)))), base = Math.atan2(dy, dx);
  return [ax + Math.cos(base - bend * a) * l1, ay + Math.sin(base - bend * a) * l1];
}

// cast: who rides the wave ('fox', 'man', 'silver' or null) and who plays on the island ('man' or 'fox').
export function createScene(canvas, { onStats, cast = {} } = {}) {
  const rider = cast.rider === undefined ? 'fox' : cast.rider, islander = cast.islander || 'man';
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, dpr = 1, L = null, far = null, near = null, grain = null, clouds = null;
  let time = 2.4, playing = false, last = 0, raf = 0, xray = false, frameMs = 0;
  let dbg = [];                                        // what x-ray mode draws, collected while painting

  // --- Paint --------------------------------------------------------------------------------------
  function path(g, pts, closed = true) {
    const n = pts.length;
    g.beginPath();
    g.moveTo(...mid(pts[0], pts[1]));
    for (let i = 1; i < (closed ? n : n - 1); i++) g.quadraticCurveTo(...pts[i], ...mid(pts[i], pts[(i + 1) % n]));
    if (closed) { g.quadraticCurveTo(...pts[0], ...mid(pts[0], pts[1])); g.closePath(); } else g.lineTo(...pts[n - 1]);
  }
  const shape = (g, pts, fill) => { path(g, pts); g.fillStyle = fill; g.fill(); };
  function stroke(g, pts, w, color, cap = 'round') { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.lineWidth = w; g.strokeStyle = color; g.lineCap = cap; g.lineJoin = 'round'; g.stroke(); }
  // A tapered line, thick in the middle and fine at the ends: for streaks, water lines and the curl.
  function taper(g, pts, w, color, end = 0.15) {
    const len = [0];
    for (let i = 1; i < pts.length; i++) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = len[len.length - 1] || 1, a = [], b = [];
    pts.forEach((p, i) => {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[Math.min(pts.length - 1, i + 1)];
      let nx = p0[1] - p1[1], ny = p1[0] - p0[0]; const d = Math.hypot(nx, ny) || 1; nx /= d; ny /= d;
      const r = (w / 2) * (end + (1 - end) * Math.sin(Math.PI * (len[i] / total)));
      a.push([p[0] + nx * r, p[1] + ny * r]); b.push([p[0] - nx * r, p[1] - ny * r]);
    });
    g.beginPath(); a.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); b.reverse().forEach(([x, y]) => g.lineTo(x, y)); g.closePath(); g.fillStyle = color; g.fill();
  }
  const poly = (g, pts, fill) => { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fillStyle = fill; g.fill(); };
  // A fox's head in rig units around c, facing f (1 right, -1 left), drawn through T. Sunglasses on.
  function foxHead(T, c, f, px) {
    const H = (dx, dy) => [c[0] + dx * f, c[1] + dy];
    poly(ctx, T([H(-9, -4), H(-6, -21), H(-1, -7)]), C.furDark);                                   // far ear
    const head = T([H(-11, 1), H(-9, -7), H(-1, -10.5), H(7, -7.5), H(14, -2), H(21, 1.5), H(18, 5), H(9, 8.5), H(0, 9.5), H(-8, 7)]);
    shape(ctx, head, C.fur);
    light(ctx, head, T([H(0, -11)])[0], T([H(0, 9)])[0], [[0, 'rgb(220 226 232 / .55)'], [0.5, 'rgb(0 0 0 / 0)'], [1, 'rgb(0 0 0 / .12)']]);
    shape(ctx, T([H(3, 3), H(18, 3.5), H(16, 6), H(9, 8.6), H(1, 8.4)]), C.chestFur);             // muzzle
    shape(ctx, T([H(-6, 3), H(2, 4), H(-1, 12), H(-7, 9.5)]), C.chestFur);                        // cheek ruff
    poly(ctx, T([H(-7, -6), H(-2, -25), H(5, -8)]), C.fur);                                        // near ear
    poly(ctx, T([H(-4.5, -8), H(-2, -20), H(2, -9)]), C.furDark);
    taper(ctx, T([H(-6, -7), H(-2, -25)]), 1.6 * px, 'rgb(220 226 232 / .6)', 0.2);
    dot(ctx, ...T([H(20.5, 2)])[0], 2.2 * px, C.shades);                                          // nose
    shape(ctx, T([H(1.5, -4.5), H(12, -5), H(12.5, -0.5), H(9, 1.8), H(3.5, 1.4), H(1, -1.5)]), C.shades);   // sunglasses
    stroke(ctx, T([H(2, -3.5), H(-7, -2)]), 1.5 * px, C.shades);
    taper(ctx, T([H(4, -3.4), H(7.5, -0.8)]), 1.6 * px, 'rgb(255 255 255 / .75)', 0.3);
  }
  // A bushy tail along a spine of points, silver along the top and white at the tip.
  function foxTail(T, spine, wMax, px) {
    const n = spine.length - 1, up = [], down = [];
    spine.forEach((p, i) => {
      const q = spine[Math.min(n, i + 1)], o = spine[Math.max(0, i - 1)], a = Math.atan2(q[1] - o[1], q[0] - o[0]);
      const u = i / n, w = wMax * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, u * 0.9 + 0.08)));
      up.push([p[0] + Math.cos(a - Math.PI / 2) * w, p[1] + Math.sin(a - Math.PI / 2) * w]);
      down.push([p[0] + Math.cos(a + Math.PI / 2) * w, p[1] + Math.sin(a + Math.PI / 2) * w]);
    });
    shape(ctx, T(up.concat(down.slice().reverse())), C.fur);
    const k = Math.round(n * 0.72);
    shape(ctx, T(up.slice(k).concat(down.slice(k).reverse())), C.chestFur);
    taper(ctx, T(up.slice(1, k + 1).map((p, i) => mid(p, spine[i + 1], 0.25))), 2.4 * px, 'rgb(201 208 215 / .8)', 0.2);
  }
  const dot = (g, x, y, r, c) => { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = c; g.fill(); };
  // Clip to a shape and lay a gradient across it: the light edge and the shadow plane.
  function light(g, pts, from, to, stops) {
    g.save(); path(g, pts); g.clip();
    const gr = g.createLinearGradient(...from, ...to); stops.forEach(([o, c]) => gr.addColorStop(o, c));
    g.fillStyle = gr; g.fillRect(0, 0, W, H); g.restore();
  }

  function makeGrain() {
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d'), img = g.createImageData(256, 256);
    seed(11);
    for (let i = 0; i < img.data.length; i += 4) { const v = 225 + rnd() * 30; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
    g.putImageData(img, 0, 0);
    return c;
  }
  function texture(g, onlyPainted) {
    const pat = g.createPattern(grain, 'repeat'); pat.setTransform?.(new DOMMatrix().scale(1 / dpr));
    g.save(); g.globalCompositeOperation = onlyPainted ? 'source-atop' : 'multiply'; g.globalAlpha = onlyPainted ? 0.12 : 0.3;
    g.fillStyle = pat; g.fillRect(0, 0, W, H); g.restore();
  }
  const layer = () => { const c = document.createElement('canvas'); c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); return [c, g]; };

  // --- Composition, from the canvas size ------------------------------------------------------------
  function layout() {
    if (H > W * 1.05) {                                  // a phone held upright
      const horizon = H * 0.54;
      return { horizon, sun: [W * 0.22, H * 0.43, W * 0.07],
        clouds: [[0.6, H * 0.39, 0.5, 0.2, 1.1]], gulls: [[0.25, H * 0.47, 0.8]],
        island: [W * 0.7, horizon + H * 0.022, W / 720], wave: [-W * 0.08, H * 0.95, W / 590], boat: [0.38, 0.5], hills: 0.6 };
    }
    const horizon = H * 0.6, k = Math.min((W * 0.56) / 620, (H * 0.5) / 300);
    return { horizon, sun: [W * 0.62, H * 0.3, Math.min(W, H) * 0.06],
      clouds: [[0.78, H * 0.13, 0.95, 0.5, 1.05], [0.55, H * 0.42, 0.6, 0.45, 1.05]], gulls: [[0.42, H * 0.28, 1], [0.48, H * 0.32, 0.75]],
      island: [W * 0.8, horizon + H * 0.03, Math.min(W / 1250, H / 740)], wave: [W * 0.01, H * 0.93, k], boat: [0.5, 0.62], hills: 1 };
  }

  // The wave in its own units: 620 wide, 300 tall, origin at the bottom left. The lip curls over to the left.
  const TIP = [52, -196];
  const CREST_CTL = [TIP, [28, -262], [112, -306], [190, -282]];
  const FACE = [[190, -282], [262, -250], [340, -70], [700, 80]];
  const CREST = bez(...CREST_CTL);

  // --- Far layer: sky, sun, distant hills, sea ------------------------------------------------------
  function paintFar() {
    const [c, g] = layer(), y = L.horizon;
    let gr = g.createLinearGradient(0, 0, 0, y); gr.addColorStop(0, C.skyTop); gr.addColorStop(0.75, C.skyLow); gr.addColorStop(1, C.haze);
    g.fillStyle = gr; g.fillRect(0, 0, W, y + 2);
    const [sx, sy, sr] = L.sun;
    gr = g.createRadialGradient(sx, sy, sr, sx, sy, sr * 3.2); gr.addColorStop(0, C.sunGlow); gr.addColorStop(1, 'rgb(255 210 122 / 0)');
    g.fillStyle = gr; g.fillRect(sx - sr * 4, sy - sr * 4, sr * 8, sr * 8);
    dot(g, sx, sy, sr, C.sun);
    // two far headlands, paler the further away they are
    const hill = (x0, x1, h, col) => shape(g, chain(bez([x0, y + 1], [lerp(x0, x1, 0.25), y - h], [lerp(x0, x1, 0.55), y - h * 1.1], [x1, y + 1], 20)), col);
    hill(W * 0.32, W * 0.62, H * 0.035 * L.hills, C.hillFar);
    hill(W * 0.46, W * 0.7, H * 0.022 * L.hills, C.hillNear);
    gr = g.createLinearGradient(0, y, 0, H); gr.addColorStop(0, C.seaFar); gr.addColorStop(0.35, C.sea); gr.addColorStop(1, C.seaDeep);
    g.fillStyle = gr; g.fillRect(0, y, W, H - y);
    seed(5);
    for (let i = 0; i < Math.round(W / 10); i++) {
      const d = rnd(), yy = y + 3 + d * d * (H - y), x = rnd() * W, len = 14 + d * 140, w = 1 + d * 3.2;
      taper(g, [[x, yy], [x + len / 2, yy - w * 0.2], [x + len, yy]], w, rnd() < 0.6 ? C.streak : C.streakDark, 0.05);
    }
    texture(g, false);
    return c;
  }

  // --- Near layer: the wave's body, the island, the palm trunk ----------------------------------------
  function paintNear() {
    const [c, g] = layer();
    const [ox, oy, k] = L.wave, P = pts => place(pts, ox, oy, k);
    const body = P(chain(CREST, bez(...FACE), [[720, 400], [-60, 400]], bez([-60, -100], [4, -112], [58, -150], TIP, 8)));
    shape(g, body, C.wave);
    light(g, body, P([[0, -300]])[0], P([[0, 40]])[0], [[0, C.waveLight], [0.45, C.wave], [1, C.waveDeep]]);
    // the thin, bright water just under the lip
    const glass = P(chain(bez([60, -232], [110, -282], [186, -272], [236, -228]), bez([236, -228], [200, -168], [130, -150], [60, -170])));
    g.save(); path(g, body); g.clip();
    light(g, glass, P([[140, -275]])[0], P([[140, -160]])[0], [[0, 'rgb(200 245 240 / .7)'], [1, 'rgb(200 245 240 / 0)']]);
    // shadow plane: the hollow under the curl
    const barrel = P(chain(bez(TIP, [62, -150], [20, -118], [-20, -108]), bez([-20, -108], [30, -70], [120, -100], [150, -180]), bez([150, -180], [165, -230], [100, -245], TIP)));
    shape(g, barrel, C.barrel);
    light(g, barrel, P([[40, -230]])[0], P([[100, -90]])[0], [[0, 'rgb(22 78 102 / 0)'], [1, 'rgb(10 40 60 / .45)']]);
    // water lines following the face
    for (const [o, a] of [[20, 0.45], [48, 0.32], [84, 0.22], [128, 0.15]]) taper(g, P(bez([150 + o * 0.6, -250 + o], [250, -215 + o], [330 + o * 0.3, -60 + o * 0.6], [700, 90 + o * 0.3], 24).slice(2, 20)), 2.6 * k, `rgb(255 255 255 / ${a})`, 0.05);
    const spiral = [];
    for (let i = 0; i < 30; i++) { const a = 2.3 + i * 0.3, r = 8 + i * 2.5; spiral.push([104 + Math.cos(a) * r * 1.1, -192 + Math.sin(a) * r]); }
    taper(g, P(spiral.reverse()), 5 * k, 'rgb(170 230 230 / .55)', 0.1);
    g.restore();

    // island: sand with a lit top and a shaded waterline, a foam ring, a starfish
    const [ix, iy, ik] = L.island, I = pts => place(pts, ix, iy, ik);
    const sand = I(chain(bez([-196, 12], [-150, -64], [130, -80], [206, 12], 24), [[206, 12]]));
    shape(g, sand, C.sand);
    light(g, sand, I([[0, -80]])[0], I([[0, 14]])[0], [[0, C.sandLight], [0.5, C.sand], [1, C.sandShade]]);
    taper(g, I([[-200, 12], [-100, 17], [0, 14], [110, 18], [210, 12]]), 7 * ik, 'rgb(253 249 239 / .9)', 0.1);
    taper(g, I([[-240, 14], [-200, 9], [-160, 14]]), 3.5 * ik, 'rgb(255 255 255 / .7)');
    taper(g, I([[170, 16], [210, 10], [256, 16]]), 3.5 * ik, 'rgb(255 255 255 / .7)');
    const star = []; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 5, r = i % 2 ? 4.4 : 11; star.push([150 + Math.cos(a) * r, -16 + Math.sin(a) * r]); }
    g.beginPath(); I(star).forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fillStyle = C.coral; g.fill();
    // palm trunk: tapering, with a shaded side and ring marks
    const spine = bez([60, -30], [80, -130], [62, -210], [104, -272], 20);
    const trunk = I([...spine.map(([x, y], i) => [x - lerp(15, 7, i / 20), y]), ...spine.slice().reverse().map(([x, y], i) => [x + lerp(7, 15, i / 20), y])]);
    g.beginPath(); trunk.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fillStyle = C.trunk; g.fill();
    g.save(); g.clip();
    const shadeSide = I(spine.map(([x, y], i) => [x + 2, y])).concat(I(spine.slice().reverse().map(([x, y], i) => [x + lerp(7, 15, i / 20) + 1, y])));
    g.beginPath(); shadeSide.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); g.fillStyle = C.trunkShade; g.fill();
    spine.forEach(([x, y], i) => { if (i % 2 || i > 19) return; const w = lerp(15, 7, i / 20); taper(g, I(bez([x - w, y + 3], [x - w / 2, y - 2], [x + w / 2, y - 2], [x + w, y + 3], 6)), 2 * ik, 'rgb(90 55 30 / .45)', 0.3); });
    g.restore();
    texture(g, true);
    return c;
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2, devicePixelRatio || 1); W = r.width; H = r.height;
    if (!W || !H) return;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    grain ||= makeGrain();
    L = layout(); far = paintFar(); near = paintNear(); clouds = null;
    draw();
  }

  // --- Things that move ----------------------------------------------------------------------------
  function cloudSprite(k) {
    const s = 24 * k, w = s * 9, h = s * 4.4, c = document.createElement('canvas');
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bx = w / 2, by = h - s * 0.4;
    g.beginPath();
    for (const [px, py, pr] of [[-2.7, -0.8, 1.05], [-1.4, -1.6, 1.45], [0.25, -2.1, 1.75], [1.9, -1.4, 1.35], [3, -0.75, 1]]) { g.moveTo(bx + px * s + pr * s, by + py * s); g.arc(bx + px * s, by + py * s, pr * s, 0, Math.PI * 2); }
    g.rect(bx - 3.7 * s, by - 0.8 * s, 7.4 * s, 0.8 * s);
    g.fillStyle = C.cloud; g.fill(); g.save(); g.clip();
    const gr = g.createLinearGradient(0, by - 1.6 * s, 0, by); gr.addColorStop(0, 'rgb(255 255 255 / 0)'); gr.addColorStop(1, C.cloudShade);
    g.fillStyle = gr; g.fillRect(0, 0, w, h); g.restore();
    return c;
  }
  function drawClouds(t) {
    clouds ||= L.clouds.map(([, , k]) => cloudSprite(k));
    L.clouds.forEach(([fx, cy, , from, to], i) => {
      const img = clouds[i], w = img.width / dpr, h = img.height / dpr, a = from * W - w, span = (to - from) * W + w;
      ctx.drawImage(img, a + (((fx - from) * W + w + t * (5 + i * 3)) % span), cy - h, w, h);
    });
  }
  function gulls(t) {
    L.gulls.forEach(([fx, gy, k], i) => {
      const s = (Math.min(W, H * 1.4) / 95) * k, x = ((fx * W + t * (22 + i * 6)) % (W + 120)) - 60, y = gy + Math.sin(t * 0.8 + i) * 6;
      const f = Math.sin(t * 4.6 + i * 1.7) * 0.9;
      taper(ctx, chain(bez([x - 2.6 * s, y - f * s], [x - 1.6 * s, y - (0.9 + f * 0.6) * s], [x - 0.6 * s, y - 0.5 * s], [x, y], 8), bez([x, y], [x + 0.6 * s, y - 0.5 * s], [x + 1.6 * s, y - (0.9 + f * 0.6) * s], [x + 2.6 * s, y - f * s], 8)), Math.max(1.8, s * 0.42), C.gull, 0.2);
    });
  }
  function boat(t) {
    const [fx, speed] = L.boat, s = Math.min(W, H * 1.4) / 130, span = W * 0.4;
    const x = W * fx + ((t * speed * 6) % span) - span / 2, y = L.horizon + 1 + Math.sin(t * 1.4) * 0.5;
    shape(ctx, [[x - 2.4 * s, y - 0.9 * s], [x + 2.4 * s, y - 0.9 * s], [x + 1.6 * s, y], [x - 1.6 * s, y]], C.navy);
    ctx.beginPath(); ctx.moveTo(x, y - 1.1 * s); ctx.lineTo(x, y - 5.6 * s); ctx.lineTo(x + 2.4 * s, y - 1.2 * s); ctx.closePath(); ctx.fillStyle = C.cloud; ctx.fill();
    ctx.beginPath(); ctx.moveTo(x - 0.3 * s, y - 1.1 * s); ctx.lineTo(x - 0.3 * s, y - 4.5 * s); ctx.lineTo(x - 2 * s, y - 1.2 * s); ctx.closePath(); ctx.fillStyle = C.coral; ctx.fill();
  }
  function ripples(t) {
    const y0 = L.horizon;
    for (let i = 0; i < Math.round(W / 60); i++) {
      const h1 = Math.abs((Math.sin(i * 127.1) * 43758.5453) % 1), h2 = Math.abs((Math.sin(i * 311.7) * 12543.13) % 1);
      const yy = y0 + 10 + h1 * h1 * (H - y0 - 30), x = ((h2 * (W + 100) + t * (5 + h1 * 14)) % (W + 100)) - 50;
      const s = 3 + h1 * 10, a = 0.2 + 0.5 * (0.5 + 0.5 * Math.sin(t * 1.5 + i));
      taper(ctx, [[x - s, yy], [x, yy - s * 0.18], [x + s, yy]], 1.2 + h1 * 1.8, `rgb(255 255 255 / ${a.toFixed(2)})`, 0.05);
    }
  }

  // Where the surfer is on the face, as a point and an angle.
  function onFace(s) {
    const [p0, p1, p2, p3] = FACE, u = 1 - s;
    const at = i => u * u * u * p0[i] + 3 * u * u * s * p1[i] + 3 * u * s * s * p2[i] + s * s * s * p3[i];
    const d = i => 3 * u * u * (p1[i] - p0[i]) + 6 * u * s * (p2[i] - p1[i]) + 3 * s * s * (p3[i] - p2[i]);
    return [at(0), at(1), Math.atan2(d(1), d(0))];
  }

  function wave(t) {
    const [ox, oy, k] = L.wave, P = pts => place(pts, ox, oy, k);
    // foam riding the crest: scallops that roll along the lip, with a shaded underside
    const top = [], under = [], n = CREST.length - 1;
    for (let i = 0; i <= 44; i++) {
      const u = i / 44, f = u * n, j = Math.min(n - 1, Math.floor(f)), [px, py] = mid(CREST[j], CREST[j + 1], f - j);
      const thick = 15 * Math.sin(Math.PI * Math.min(1, u * 1.12)) + 3, bump = 5.5 * Math.abs(Math.sin(u * 24 - t * 2.6));
      top.push([px, py - thick * 0.35 - bump]); under.push([px + 2, py + thick * 0.8]);
    }
    const foam = P(top.concat(under.slice().reverse()));
    shape(ctx, foam, C.foam);
    light(ctx, foam, P([[100, -300]])[0], P([[100, -230]])[0], [[0, 'rgb(0 0 0 / 0)'], [0.6, 'rgb(0 0 0 / 0)'], [1, 'rgb(150 200 200 / .5)']]);
    for (let i = 0; i < 14; i++) {                                     // spray thrown off the lip
      const life = (t * 0.9 + i / 14) % 1, a = -2 - (i % 5) * 0.18, v = 60 + (i % 4) * 18;
      const [[sx, sy]] = P([[TIP[0] + Math.cos(a) * v * life, TIP[1] - 8 + Math.sin(a) * v * life + 120 * life * life]]);
      ctx.globalAlpha = 1 - life; dot(ctx, sx, sy, (2.8 - life * 1.4) * k, C.foam); ctx.globalAlpha = 1;
    }
    if (xray) {
      dbg.push({ bez: P(CREST_CTL), label: 'crest · cubic Bézier' }, { bez: P(FACE), label: 'face · cubic Bézier' });
      dbg.push({ ride: P(Array.from({ length: 24 }, (_, i) => onFace(0.24 + (0.2 * i) / 23).slice(0, 2))) });
    }
    if (rider) surfer(t, P, k);
  }

  function surfer(t, P, k) {
    const cyc = (t / 5.5) % 1, wob = Math.sin(cyc * Math.PI * 2);
    const s = 0.24 + 0.2 * (0.5 - 0.5 * Math.cos(cyc * Math.PI * 2));
    const [fx, fy, ang] = onFace(s);
    const crouch = 0.5 + 0.5 * Math.sin(cyc * Math.PI * 2 - 0.6);           // deepest through the bottom turn
    const tilt = ang * 0.75 - wob * 0.22;
    const [[x, y]] = P([[fx, fy - 5]]);
    const sk = k * 0.95, B = pts => place(pts, x, y, sk, tilt);
    const tail = B([[-52, -2]])[0];
    for (let i = 0; i < 10; i++) {                                     // the fan of spray off the tail
      const life = (t * 1.6 + i / 10) % 1, a = tilt + Math.PI + 0.45 + (i % 3) * 0.32, v = (22 + (i % 4) * 10) * sk;
      ctx.globalAlpha = (1 - life) * 0.95;
      dot(ctx, tail[0] + Math.cos(a) * v * life, tail[1] + Math.sin(a) * v * life - 18 * sk * life + 14 * sk * life * life, (2.6 - life) * sk, C.foam);
      ctx.globalAlpha = 1;
    }
    // board: coral with a cream stringer and a shaded rail
    const board = B(chain(bez([-56, 0], [-50, -11], [36, -12], [58, -6], 14), bez([58, -6], [44, 5], [-36, 6], [-56, 0], 14)));
    shape(ctx, board, C.coral);
    light(ctx, board, B([[0, -10]])[0], B([[0, 5]])[0], [[0, 'rgb(255 255 255 / .15)'], [0.55, 'rgb(0 0 0 / 0)'], [1, 'rgb(150 40 20 / .45)']]);
    taper(ctx, B([[-46, -3], [0, -4.5], [50, -6]]), 2.2 * sk, C.cream, 0.3);
    // the body, built from the feet up
    const back = [-20, -6], front = [22, -6];
    // the board tips with the face; the body leans back toward upright so the rider keeps balance
    const up = -tilt * 0.75, rot = ([vx, vy], a) => [vx * Math.cos(a) - vy * Math.sin(a), vx * Math.sin(a) + vy * Math.cos(a)];
    const hip = [2 + crouch * 2, -50 + crouch * 12], lean = 0.3 + crouch * 0.16 + up;
    const chest = [hip[0] + Math.sin(lean) * 30, hip[1] - Math.cos(lean) * 30];
    const head = [chest[0] + Math.sin(lean * 0.8) * 15, chest[1] - Math.cos(lean * 0.8) * 15];
    const kneeB = joint(back, hip, 25, 26, -1), kneeF = joint(front, hip, 25, 26, -1);
    const hb = rot([-30 - wob * 4, 6 + wob * 4], up), hf = rot([32 + wob * 3, 12 - wob * 5], up);
    const handB = [chest[0] + hb[0], chest[1] + hb[1]], handF = [chest[0] + hf[0], chest[1] + hf[1]];
    const elbowB = joint(chest, handB, 18, 18, 1), elbowF = joint(chest, handF, 18, 18, -1);
    if (rider === 'fox') {
      // tail streams out behind, a beat behind the body
      const base = [hip[0] - 6, hip[1] + 2];
      const spine = Array.from({ length: 12 }, (_, i) => { const u = i / 11; return [base[0] - u * 52, base[1] - u * 16 - Math.sin(t * 3.2 - u * 2.4) * u * 9 - u * u * 6]; });
      foxTail(B, spine, 11, sk);
      stroke(ctx, B([back, kneeB, hip]), 10 * sk, C.furDark);
      stroke(ctx, B([chest, elbowB, handB]), 7.5 * sk, C.furDark); dot(ctx, ...B([handB])[0], 4.2 * sk, C.shades);
      stroke(ctx, B([hip, chest]), 21 * sk, C.fur);
      const fwd = rot([5, 0], lean);
      stroke(ctx, B([[lerp(hip[0], chest[0], 0.3) + fwd[0], lerp(hip[1], chest[1], 0.3) + fwd[1]], [chest[0] + fwd[0], chest[1] + fwd[1]]]), 9 * sk, C.chestFur);
      stroke(ctx, B([front, kneeF, hip]), 10.5 * sk, C.fur);
      for (const f of [back, front]) poly(ctx, B([[f[0] - 5, f[1] + 1], [f[0] + 7, f[1] + 1], [f[0] + 5, f[1] - 3], [f[0] - 3, f[1] - 4]]), C.shades);
      foxHead(B, [head[0] + 1, head[1] - 2], 1, sk);
      stroke(ctx, B([chest, elbowF, handF]), 7.5 * sk, C.fur); dot(ctx, ...B([handF])[0], 4.2 * sk, C.shades);
    } else {
    stroke(ctx, B([back, kneeB, hip]), 9 * sk, C.navy);                            // far leg, in shadow
    stroke(ctx, B([chest, elbowB, handB]), 6.5 * sk, C.navy);                      // far arm
    dot(ctx, ...B([handB])[0], 3.4 * sk, C.skinShade);
    stroke(ctx, B([hip, chest]), 16 * sk, C.navyLight);                             // wetsuit torso
    stroke(ctx, B([front, kneeF, hip]), 9.5 * sk, C.navyLight);                     // near leg
    for (const f of [back, front]) stroke(ctx, B([[f[0] - 4, f[1] + 1], [f[0] + 5, f[1] + 1]]), 5 * sk, C.skinShade);
    const [[hx, hy]] = B([head]);
    dot(ctx, hx, hy, 9.5 * sk, C.skin);
    shape(ctx, B(chain(bez([head[0] - 9.6, head[1] + 1], [head[0] - 11, head[1] - 12], [head[0] + 5, head[1] - 15], [head[0] + 9.4, head[1] - 4], 12)).concat([[head[0] + 2, head[1] - 4], [head[0] - 4, head[1] + 3]])), C.hair);
    if (rider === 'silver') {
      shape(ctx, B(chain(bez([head[0] - 9.6, head[1] + 1], [head[0] - 11, head[1] - 12], [head[0] + 5, head[1] - 15], [head[0] + 9.4, head[1] - 4], 12)).concat([[head[0] + 2, head[1] - 4], [head[0] - 4, head[1] + 3]])), C.silverHair);
      shape(ctx, B([[head[0] + 1.5, head[1] - 3.5], [head[0] + 9.8, head[1] - 4], [head[0] + 9.6, head[1] + 0.5], [head[0] + 3, head[1] + 0.6]]), C.shades);
      stroke(ctx, B([[head[0] + 2, head[1] - 2.6], [head[0] - 5, head[1] - 1.6]]), 1.3 * sk, C.shades);
      taper(ctx, B([[head[0] + 3.6, head[1] - 2.8], [head[0] + 6, head[1] - 0.4]]), 1.3 * sk, 'rgb(255 255 255 / .75)', 0.3);
      stroke(ctx, B([[head[0] + 2, head[1] + 5.2], [head[0] + 8, head[1] + 4]]), 2.2 * sk, 'rgb(200 205 210 / .7)');
    } else dot(ctx, ...B([[head[0] + 5, head[1] - 1]])[0], 1.3 * sk, C.hair);
    stroke(ctx, B([chest, elbowF, handF]), 6.5 * sk, C.navyLight);                 // near arm
    dot(ctx, ...B([handF])[0], 3.4 * sk, C.skin);
    }
    if (xray) {
      dbg.push({ bones: [B([back, kneeB, hip]), B([front, kneeF, hip]), B([hip, chest, head]), B([chest, elbowB, handB]), B([chest, elbowF, handF])] });
      dbg.push({ joint: B([kneeF])[0], label: 'knee · two-bone IK' }, { joint: B([hip])[0], label: 'hip' }, { joint: B([handF])[0], label: 'hand target' });
      dbg.push({ marker: [x, y], label: `ride t = ${s.toFixed(2)}` });
    }
  }

  function island(t) {
    const [ix, iy, ik] = L.island, I = pts => place(pts, ix, iy, ik);
    // fronds: solid leaves, two-toned along the midrib, each swaying on its own
    const crown = [104, -274], ribs = [];
    const fronds = [[-2.8, 132, 72], [-2.15, 112, 24], [-1.4, 92, -6], [-0.6, 126, 40], [0.12, 120, 82], [2.75, 104, 86], [-1.8, 82, 6]];
    fronds.forEach(([a0, len, droop], i) => {
      const a = a0 + Math.sin(t * 1.1 + i * 1.3) * 0.05 + Math.sin(t * 0.37) * 0.03;
      const end = [crown[0] + Math.cos(a) * len, crown[1] + Math.sin(a) * len + droop];
      const m = [crown[0] + Math.cos(a) * len * 0.55, crown[1] + Math.sin(a) * len * 0.55 - 20];
      const rib = bez(crown, m, m, end, 18);
      const side = (sgn, wMax) => rib.map(([px, py], n) => {
        const q = rib[Math.min(rib.length - 1, n + 1)], p0 = rib[Math.max(0, n - 1)], ta = Math.atan2(q[1] - p0[1], q[0] - p0[0]);
        const w = wMax * Math.sin(Math.PI * Math.min(1, (n / (rib.length - 1)) * 1.05)) * (0.85 + 0.15 * Math.sin(n * 2.4));
        return [px + Math.cos(ta + sgn * Math.PI / 2) * w, py + Math.sin(ta + sgn * Math.PI / 2) * w + w * 0.35];
      });
      const upper = side(-1, 15), lower = side(1, 13);
      shape(ctx, I(upper.concat(rib.slice().reverse())), i % 2 ? C.leafLight : C.leaf);
      shape(ctx, I(lower.concat(rib.slice().reverse())), C.leafShade);
      // notches between the leaflets
      for (let n = 3; n < rib.length - 2; n += 2) { const [px, py] = rib[n]; for (const s of [upper[n], lower[n]]) taper(ctx, I([[px, py], mid([px, py], s, 0.6), s]), 1.4 * ik, 'rgb(251 250 247 / .55)', 0.1); }
      ribs.push(I([crown, m, m, end]));
    });
    for (const [cx, cy] of [[96, -266], [112, -263], [104, -255]]) { const [[px, py]] = I([[cx, cy]]); dot(ctx, px, py, 8 * ik, C.nut); dot(ctx, px - 2.5 * ik, py - 2.5 * ik, 2.5 * ik, 'rgb(255 255 255 / .18)'); }

    // the ukulele player, cross-legged, facing the wave; he keeps time with his head
    const bpm = 96, beat = t * Math.PI * 2 * (bpm / 60), sway = Math.sin(beat / 2) * 2;
    const fox = islander === 'fox', O = fox ? [-46, -52] : [-40, -56], G = pts => I(place(pts, ...O, fox ? 1.15 : 1.05));
    if (fox) {
      const wag = Math.sin(t * 1.7) * 4;
      foxTail(G, bez([14, 2], [44, 0 + wag], [34, 22], [-26, 17], 14), 9, ik);
      shape(ctx, G(ell(8, -5, 16, 12, 24)), C.fur);                                  // haunch
    } else {
    stroke(ctx, G([[8, 0], [30, 7], [-8, 14]]), 12, C.skinShade);                  // far leg
    stroke(ctx, G([[-6, 0], [-30, 7], [12, 15]]), 12, C.skin);                     // near leg
    stroke(ctx, G([[-20, 3], [20, 3]]), 19, C.sandShade);                          // shorts
    }
    const shirt = G([[-17, 4], [17, 4], [15 + sway * 0.4, -40], [-17 + sway * 0.4, -42]]);
    shape(ctx, shirt, C.coral);
    light(ctx, shirt, G([[-17, 0]])[0], G([[17, 0]])[0], [[0, 'rgb(255 255 255 / .1)'], [1, 'rgb(150 40 20 / .3)']]);
    for (const [fx, fy] of [[-8, -10], [6, -27], [-6, -33], [8, -7], [-11, -22]]) { const [[px, py]] = G([[fx + sway * 0.2, fy]]); for (let p = 0; p < 5; p++) { const a = p * 1.2566; dot(ctx, px + Math.cos(a) * 1.9 * ik, py + Math.sin(a) * 1.9 * ik, 1.6 * ik, C.cream); } dot(ctx, px, py, 1 * ik, C.sun); }
    const head = [-2 + sway, -58 - Math.abs(Math.sin(beat)) * 2];
    if (fox) {
      for (const px of [-15, 1]) shape(ctx, G(ell(px, 9, 7.5, 3.6, 16)), C.shades);      // paws on the sand
      shape(ctx, G(ell(-1 + sway * 0.5, -42, 13, 7, 20)), C.fur);                       // neck ruff over the collar
      shape(ctx, G(ell(-6 + sway * 0.5, -40, 7, 5, 16)), C.chestFur);
      foxHead(G, [head[0] - 1, head[1] + 9], -1, ik * 1.15);
    }
    else {
    const [[hx, hy]] = G([head]);
    dot(ctx, hx, hy, 13.5 * ik * 1.05, C.skin);
    shape(ctx, G(chain(bez([head[0] - 13.8, head[1] + 3], [head[0] - 16, head[1] - 19], [head[0] + 15, head[1] - 21], [head[0] + 13.8, head[1] - 1], 14)).concat([[head[0] + 6, head[1] - 8], [head[0] - 2, head[1] - 6.5], [head[0] - 9, head[1] - 3]])), C.hair);
    for (const ex of [-5.5, 5]) taper(ctx, G(bez([head[0] + ex - 3, head[1] + 1.5], [head[0] + ex - 1, head[1] - 1], [head[0] + ex + 1, head[1] - 1], [head[0] + ex + 3, head[1] + 1.5], 6)), 1.8 * ik, C.hair, 0.4);   // eyes shut, lost in it
    taper(ctx, G(bez([head[0] - 4, head[1] + 6.5], [head[0] - 2, head[1] + 9.5], [head[0] + 2, head[1] + 9.5], [head[0] + 4, head[1] + 6.5], 6)), 1.8 * ik, C.hair, 0.4);
    }
    // ukulele across the chest, neck up to his right
    const UO = [6 + sway * 0.3, -20], U = pts => G(place(pts, ...UO, 1, 0.45));
    const uke = U(chain(bez([-16, 0], [-16, -11], [0, -12], [2, -4], 8), bez([2, -4], [6, -16], [24, -16], [24, 0], 8), bez([24, 0], [24, 16], [6, 16], [2, 4], 8), bez([2, 4], [0, 12], [-16, 11], [-16, 0], 8)));
    shape(ctx, uke, C.wood);
    light(ctx, uke, U([[0, -14]])[0], U([[0, 14]])[0], [[0, 'rgb(255 255 255 / .15)'], [1, 'rgb(110 60 20 / .35)']]);
    dot(ctx, ...U([[7, 0]])[0], 3.6 * ik, C.woodDark);
    shape(ctx, U([[-14, -2.6], [-58, -2.4], [-58, 2.4], [-14, 2.6]]), C.woodShade);
    shape(ctx, U([[-58, -4], [-70, -5], [-70, 5], [-58, 4]]), C.woodDark);
    const shL = [-14 + sway * 0.4, -36], shR = [12 + sway * 0.4, -36];
    const fret = place([[-40, 0]], ...UO, 1, 0.45)[0], strum = [14 + Math.sin(beat) * 1.5, -18 + Math.sin(beat) * 5];
    const elL = joint(shL, fret, 16, 18, 1), elR = joint(shR, strum, 17, 17, -1);
    const armFar = fox ? C.furDark : C.skinShade, armNear = fox ? C.fur : C.skin, paw = fox ? C.shades : null;
    stroke(ctx, G([shL, elL, fret]), 8.5, armFar); dot(ctx, ...G([fret])[0], 4.6 * ik, paw || C.skinShade);
    stroke(ctx, G([shR, elR, strum]), 8.5, armNear); dot(ctx, ...G([strum])[0], 4.6 * ik, paw || C.skin);
    // notes drifting up toward the palm
    for (let i = 0; i < 3; i++) {
      const life = (t * 0.32 + i / 3) % 1, nx = 10 + life * 70 + Math.sin(life * 9 + i) * 10, ny = -70 - life * 120;
      ctx.globalAlpha = Math.max(0, Math.min(1, life * 5, (1 - life) * 3));
      const N = pts => G(place(pts, nx, ny, 1.25, -0.2 + Math.sin(life * 7) * 0.15));
      const head1 = N(ell(0, 0, 4.4, 3.3, 16, -0.4)); shape(ctx, head1, C.navy);
      stroke(ctx, N([[3.8, -1], [3.8, -18]]), 1.7 * ik, C.navy);
      if (i % 2) shape(ctx, N(chain(bez([3.8, -18], [9, -15], [11, -11], [9, -6], 8), bez([9, -6], [9, -10], [7, -13], [3.8, -14], 8))), C.navy);
      else { shape(ctx, N(ell(14, -4, 4.4, 3.3, 16, -0.4)), C.navy); stroke(ctx, N([[17.8, -5], [17.8, -22]]), 1.7 * ik, C.navy); stroke(ctx, N([[3.8, -18], [17.8, -22]]), 3.4 * ik, C.navy, 'butt'); }
      ctx.globalAlpha = 1;
    }
    if (xray) {
      dbg.push({ bones: [G([shR, elR, strum]), G([shL, elL, fret]), G([[0, 0], [-2 + sway * 0.4, -40], head])] });
      dbg.push({ joint: G([elR])[0], label: `strum · ${bpm} bpm` }, { joint: G([fret])[0], label: 'fret hand' });
      ribs.forEach(r => dbg.push({ bez: r }));
    }
  }

  // The bottom of the hero: the sea ends on a gentle swell line and the page takes over.
  function shore() {
    const edge = [];
    for (let x = -20; x <= W + 40; x += 20) edge.push([x, H - 16 + Math.sin(x / 60) * 5 + Math.sin(x / 23) * 1.5]);
    path(ctx, edge.concat([[W + 40, H + 40], [-20, H + 40]])); ctx.fillStyle = C.page; ctx.fill();
  }

  // --- X-ray: the machinery, drawn over a faded picture ---------------------------------------------
  function drawXray() {
    ctx.fillStyle = C.xrayFog; ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.font = '500 11px "Geist Mono", ui-monospace, Menlo, monospace'; ctx.textBaseline = 'middle';
    const label = (x, y, text) => { const w = ctx.measureText(text).width + 10; ctx.fillStyle = C.xray; ctx.fillRect(x, y - 9, w, 18); ctx.fillStyle = '#fff'; ctx.fillText(text, x + 5, y + 0.5); };
    let bones = 0;
    for (const d of dbg) {
      ctx.lineWidth = 1.25; ctx.strokeStyle = C.xray; ctx.setLineDash([]);
      if (d.bez) {
        const [a, b, c2, e] = d.bez;
        ctx.strokeStyle = C.xrayDim; ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.moveTo(...e); ctx.lineTo(...c2); ctx.stroke();
        ctx.strokeStyle = C.xray; ctx.beginPath(); ctx.moveTo(...a); ctx.bezierCurveTo(...b, ...c2, ...e); ctx.stroke();
        for (const p of [b, c2]) { ctx.fillStyle = '#fff'; ctx.fillRect(p[0] - 3.5, p[1] - 3.5, 7, 7); ctx.strokeRect(p[0] - 3.5, p[1] - 3.5, 7, 7); }
        for (const p of [a, e]) dot(ctx, p[0], p[1], 3.2, C.xray);
        if (d.label) label(b[0] + 8, b[1] - 12, d.label);
      }
      if (d.ride) { ctx.setLineDash([4, 5]); ctx.lineWidth = 2; ctx.beginPath(); d.ride.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); ctx.setLineDash([]); }
      if (d.bones) for (const b of d.bones) { bones += b.length - 1; ctx.beginPath(); b.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.lineWidth = 2; ctx.stroke(); for (const [x, y] of b) { dot(ctx, x, y, 3.6, '#fff'); ctx.beginPath(); ctx.arc(x, y, 3.6, 0, Math.PI * 2); ctx.lineWidth = 1.5; ctx.stroke(); } }
      if (d.joint && d.label) { ctx.beginPath(); ctx.arc(...d.joint, 7, 0, Math.PI * 2); ctx.stroke(); ctx.beginPath(); ctx.moveTo(d.joint[0] + 7, d.joint[1]); ctx.lineTo(d.joint[0] + 18, d.joint[1]); ctx.stroke(); label(d.joint[0] + 18, d.joint[1], d.label); }
      if (d.marker) { dot(ctx, ...d.marker, 4.5, C.xray); label(d.marker[0] + 10, d.marker[1] + 20, d.label); }
    }
    ctx.restore();
    return bones;
  }

  // --- One frame ----------------------------------------------------------------------------------
  function draw() {
    if (!L || !far) return;
    const t0 = performance.now(), t = time;
    dbg = [];
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(far, 0, 0, W, H);
    drawClouds(t); gulls(t); boat(t); ripples(t);
    ctx.drawImage(near, 0, 0, W, H);
    island(t); wave(t);
    const bones = xray ? drawXray() : 0;
    shore();
    frameMs = frameMs ? frameMs * 0.9 + (performance.now() - t0) * 0.1 : performance.now() - t0;
    onStats?.({ ms: frameMs, bones, xray });
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    if (!last) last = now;
    const dt = now - last;
    if (dt < 1000 / FPS - 2) return;
    time += Math.min(dt, 100) / 1000; last = now; draw();
  }
  const play = () => { if (playing) return; playing = true; last = 0; raf = requestAnimationFrame(loop); };
  const pause = () => { playing = false; cancelAnimationFrame(raf); };

  new ResizeObserver(resize).observe(canvas);
  resize();
  return {
    play, pause, draw,
    get playing() { return playing; },
    get xray() { return xray; },
    setXray(on) { xray = on; draw(); },
    setTime(s) { time = s; draw(); },
  };
}
