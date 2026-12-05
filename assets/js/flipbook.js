// The hero: a crayon flipbook. A surfer carves along a wave while a guy on an island plays the ukulele.
// Everything is redrawn ten times a second with fresh wobble, the way a flipbook is redrawn page by
// page, so the lines "boil". The layout is worked out from the canvas size, so a tall phone screen
// gets its own composition instead of a shrunken wide one.

const C = {
  ink: '#2a2622', sea: '#3d8fd1', deep: '#2a6fae', foam: '#ffffff', sand: '#f2cc74', sun: '#ffc93c',
  palm: '#4f9a48', trunk: '#a8703f', coral: '#ef6a4e', skin: '#e9b48c', hair: '#3a2a20', cloud: '#ffffff', shorts: '#2a6fae', paper: '#fbf7ee',
};
const FPS = 10;

// --- A seeded random, so each page of the flipbook can be drawn again exactly ---
let rnd = Math.random;
function seed(s) {
  let a = s >>> 0;
  rnd = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const j = a => (rnd() - 0.5) * 2 * a;

// --- Shapes as point lists ---
function bez([x0, y0], [x1, y1], [x2, y2], [x3, y3], n = 12) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
  }
  return out;
}
const ell = (cx, cy, rx, ry, n = 16, a0 = 0) => Array.from({ length: n }, (_, i) => { const a = a0 + (i / n) * Math.PI * 2; return [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]; });
// Long straight edges get extra points, so the wobble stays a wobble and a rectangle stays a rectangle.
function dense(pts, step = 40, closed = true) {
  const out = [];
  pts.forEach((p, i) => {
    if (!closed && i === pts.length - 1) return out.push(p);
    const q = pts[(i + 1) % pts.length], n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / step));
    for (let k = 0; k < n; k++) out.push([p[0] + (q[0] - p[0]) * k / n, p[1] + (q[1] - p[1]) * k / n]);
  });
  return out;
}
const chain = (...parts) => parts.flatMap((p, i) => (i ? p.slice(1) : p));
// Place local points: scale k, rotate r, move to (x, y)
const place = (pts, x, y, k, r = 0) => { const c = Math.cos(r), s = Math.sin(r); return pts.map(([a, b]) => [x + (a * c - b * s) * k, y + (a * s + b * c) * k]); };

export function createFlipbook(canvas, { onFrame } = {}) {
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0, pen = 2.4, L = null;
  let frame = 0, playing = false, last = 0, raf = 0;

  // --- Pen strokes ---
  function trace(pts, amp, closed) {
    const p = pts.map(([x, y]) => [x + j(amp), y + j(amp)]);
    ctx.beginPath();
    ctx.moveTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length - 1; i++) ctx.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
    const z = p[p.length - 1];
    ctx.lineTo(z[0], z[1]);
    if (closed) ctx.closePath();
  }
  function line(pts, { w = 1, c = C.ink, amp = 1, closed = false, passes = 2 } = {}) {
    ctx.strokeStyle = c; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (let k = 0; k < passes; k++) {
      ctx.lineWidth = pen * w * (k ? 0.6 : 1);
      ctx.globalAlpha = k ? 0.5 : 0.92;
      trace(pts, pen * 0.7 * amp, closed);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  // Coloured in like a kid does it: a pale wash, then a scribble back and forth across the shape.
  function fill(pts, c, { gap = 1, angle = -0.5, wash = 0.35, scribble = 0.75, solid = false } = {}) {
    ctx.save();
    trace(pts, pen * 0.4, true);
    if (solid) { ctx.fillStyle = C.paper; ctx.fill(); }          // hide whatever is behind, e.g. the horizon
    ctx.globalAlpha = wash; ctx.fillStyle = c; ctx.fill();
    ctx.clip();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, R = Math.hypot(x1 - x0, y1 - y0) / 2 + 4;
    const ca = Math.cos(angle), sa = Math.sin(angle), step = pen * 2.6 * gap;
    ctx.beginPath();
    let side = -1;
    for (let v = -R; v <= R; v += step) {
      for (const u of side < 0 ? [-R, R] : [R, -R]) {
        const uu = u + j(R * 0.06), vv = v + j(step * 0.35);
        ctx.lineTo(cx + uu * ca - vv * sa, cy + uu * sa + vv * ca);
      }
      side = -side;
    }
    ctx.globalAlpha = scribble; ctx.strokeStyle = c; ctx.lineWidth = pen * 1.15; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.restore();
  }
  const shape = (pts, c, o = {}) => { fill(pts, c, o); line(pts, { closed: true, ...o.line }); };

  // --- Composition, from the canvas size ---
  function layout() {
    const tall = H > W * 1.05;
    if (tall) {
      const horizon = H * 0.53;
      return {
        tall, horizon,
        sun: [W * 0.17, H * 0.43, W * 0.07],
        clouds: [[0.55, H * 0.38, 0.42, 0.3, 1]],
        island: [W * 0.7, horizon + H * 0.02, W / 760],
        wave: [-W * 0.06, H * 0.95, (W * 1.0) / 620],
        gull: [H * 0.46],
      };
    }
    const horizon = H * 0.6;
    const k = Math.min((W * 0.56) / 620, (H * 0.5) / 300);
    return {
      tall, horizon,
      sun: [W * 0.66, H * 0.17, Math.min(W, H) * 0.055],
      clouds: [[0.62, H * 0.12, 0.85, 0.5, 1], [0.3, H * 0.47, 0.55, 0, 1]],
      island: [W * 0.8, horizon + H * 0.03, Math.min(W / 1300, H / 760)],
      wave: [W * 0.01, H * 0.93, k],
      gull: [H * 0.3],
    };
  }

  function resize() {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
    W = r.width; H = r.height;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    pen = Math.max(1.7, Math.min(3, Math.min(W, H * 1.4) / 420));
    L = layout();
    draw();
  }

  // --- The pieces ---
  function sun(t) {
    const [x, y, r] = L.sun;
    shape(ell(x, y, r, r, 18), C.sun, { angle: 0.8 });
    const turn = t * 0.06;
    for (let i = 0; i < 10; i++) {
      const a = turn + (i / 10) * Math.PI * 2, r0 = r * 1.3, r1 = r * (i % 2 ? 1.65 : 1.85);
      line([[x + Math.cos(a) * r0, y + Math.sin(a) * r0], [x + Math.cos(a) * r1, y + Math.sin(a) * r1]], { c: '#e9a21a', w: 0.9 });
    }
    // a face: it is that kind of drawing
    line([[x - r * 0.32, y - r * 0.15], [x - r * 0.3, y - r * 0.05]], { w: 0.9 });
    line([[x + r * 0.3, y - r * 0.15], [x + r * 0.32, y - r * 0.05]], { w: 0.9 });
    line(bez([x - r * 0.4, y + r * 0.2], [x - r * 0.2, y + r * 0.5], [x + r * 0.2, y + r * 0.5], [x + r * 0.4, y + r * 0.2], 6), { w: 0.9 });
  }

  function cloud(cx, cy, k) {
    const s = pen * 18 * k;
    const pts = chain(
      bez([cx - 3 * s, cy], [cx - 3.6 * s, cy - 1.4 * s], [cx - 1.8 * s, cy - 1.9 * s], [cx - 1.2 * s, cy - 1.1 * s], 5),
      bez([cx - 1.2 * s, cy - 1.1 * s], [cx - 0.9 * s, cy - 2.6 * s], [cx + 1.3 * s, cy - 2.5 * s], [cx + 1.2 * s, cy - 1.2 * s], 6),
      bez([cx + 1.2 * s, cy - 1.2 * s], [cx + 2.4 * s, cy - 2 * s], [cx + 3.8 * s, cy - 0.6 * s], [cx + 3 * s, cy], 5),
    );
    shape(pts.concat([[cx - 3 * s, cy]]), C.cloud, { wash: 0.9, scribble: 0.0 });
  }

  function sea(t) {
    const y = L.horizon;
    shape(dense([[-20, y], [W + 20, y], [W + 20, H + 20], [-20, H + 20]], 50), C.sea, { angle: 0.12, gap: 1.25, wash: 0.42, scribble: 0.55, line: { w: 1 } });
    // little wave ticks drifting toward the shore
    const h = i => { const s = Math.sin(i * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };   // fixed per tick, so ticks keep their place
    const n = Math.round(W / 45);
    for (let i = 0; i < n; i++) {
      const row = h(i), x = ((h(i + 50) * (W + 80) + t * 1.6 * (0.6 + row)) % (W + 80)) - 40, yy = y + 14 + row * (H - y - 20);
      const s = pen * (2.5 + row * 3.5);
      line([[x - s * 2, yy], [x - s, yy - s * 0.8], [x, yy], [x + s, yy - s * 0.8], [x + s * 2, yy]], { c: C.foam, w: 0.8, passes: 1 });
    }
  }

  // The wave in its own coordinates: 620 wide, 300 tall, origin at the bottom left. The lip curls over to the left.
  const FACE = [[190, -282], [262, -250], [340, -70], [700, 80]];   // runs off the bottom of the page
  function wave(t) {
    const [ox, oy, k] = L.wave, P = pts => place(pts, ox, oy, k);
    const tip = [52, -196];
    const top = chain(bez(tip, [28, -262], [112, -306], [190, -282], 8), bez(...FACE, 14));
    const body = chain(top, dense([[700, 80], [720, 400], [-60, 400], [-60, -100]], 60, false), bez([-60, -100], [4, -112], [58, -150], tip, 6));
    fill(P(body), C.sea, { angle: -0.9, wash: 0.5, scribble: 0.8, solid: true });
    line(P(chain(bez([-60, -100], [4, -112], [58, -150], tip, 6), top)), { w: 1.1 });
    // the hollow under the lip, and the curl
    const barrel = chain(bez(tip, [62, -150], [20, -118], [-20, -108], 5), bez([-20, -108], [30, -70], [110, -110], [150, -190], 6), bez([150, -190], [170, -240], [100, -250], tip, 5));
    fill(P(barrel), C.deep, { angle: 0.6, wash: 0.45, scribble: 0.6 });
    const spiral = [];
    for (let i = 0; i < 26; i++) { const a = 2.2 + i * 0.33, r = 10 + i * 2.6; spiral.push([108 + Math.cos(a) * r * 1.1, -196 + Math.sin(a) * r]); }
    line(P(spiral.reverse()), { w: 1.1 });
    // foam along the crest; it froths differently on every page
    const foam = bez(tip, [28, -262], [112, -306], [230, -266], 9);
    foam.forEach(([fx, fy], i) => {
      const r = 9 + ((i * 7 + t) % 5) * 2.2;
      shape(P(ell(fx + j(3), fy - 4 + j(3), r, r * 0.85, 10)), C.foam, { wash: 1, scribble: 0 });
    });
    // spray off the lip
    for (let i = 0; i < 6; i++) {
      const a = -2.2 - i * 0.25 + j(0.2), d = 40 + ((t * 3 + i * 13) % 40);
      const [sx, sy] = P([[tip[0] + Math.cos(a) * d * 0.6, tip[1] - 30 + Math.sin(a) * d * 0.8]])[0];
      ctx.fillStyle = C.foam; ctx.beginPath(); ctx.arc(sx, sy, pen * 1.4, 0, 7); ctx.fill();
      line([[sx - pen, sy], [sx + pen, sy]], { w: 0.5, passes: 1 });
    }
    surfer(t, P, k);
  }

  // Where the surfer is on the face: up and down the line, as a point and an angle.
  function onFace(s) {
    const [p0, p1, p2, p3] = FACE, u = 1 - s;
    const x = u * u * u * p0[0] + 3 * u * u * s * p1[0] + 3 * u * s * s * p2[0] + s * s * s * p3[0];
    const y = u * u * u * p0[1] + 3 * u * u * s * p1[1] + 3 * u * s * s * p2[1] + s * s * s * p3[1];
    const dx = 3 * u * u * (p1[0] - p0[0]) + 6 * u * s * (p2[0] - p1[0]) + 3 * s * s * (p3[0] - p2[0]);
    const dy = 3 * u * u * (p1[1] - p0[1]) + 6 * u * s * (p2[1] - p1[1]) + 3 * s * s * (p3[1] - p2[1]);
    return [x, y, Math.atan2(dy, dx)];
  }
  const trail = [];
  function surfer(t, P, k) {
    const cyc = (t % 48) / 48, s = 0.26 + 0.22 * (0.5 - 0.5 * Math.cos(cyc * Math.PI * 2));
    const [fx, fy, ang] = onFace(s);
    const goingUp = Math.sin(cyc * Math.PI * 2) < 0;
    const tilt = ang * 0.7 + (goingUp ? -0.28 : 0.18);
    const [[x, y]] = P([[fx, fy - 6]]);
    const sk = k * 0.95;
    // spray behind the board on the turns
    if (t % 2 === 0) trail.push([x, y, 0, goingUp ? -1 : 1]);
    while (trail.length > 7) trail.shift();
    trail.forEach((d, i) => {
      d[2]++;
      const age = d[2], dir = d[3];
      for (let n = 0; n < 3; n++) {
        const sx = d[0] - dir * age * pen * 3 + j(6), sy = d[1] - age * pen * (2.2 - n * 0.6) + j(4);
        ctx.globalAlpha = Math.max(0, 1 - age / 9);
        ctx.fillStyle = C.foam; ctx.beginPath(); ctx.arc(sx, sy, pen * (1.8 - n * 0.4), 0, 7); ctx.fill();
        ctx.strokeStyle = C.ink; ctx.lineWidth = pen * 0.5; ctx.stroke();
      }
      ctx.globalAlpha = 1;
    });
    const B = pts => place(pts, x, y, sk, tilt);
    // the board
    const board = chain(bez([-48, 0], [-40, -12], [30, -12], [52, -4], 7), bez([52, -4], [40, 6], [-30, 7], [-48, 0], 7));
    shape(B(board), C.coral, { wash: 0.8, scribble: 0.7, angle: 1.2 });
    line(B([[-36, -3], [40, -4]]), { c: '#fff', w: 0.7, passes: 1 });
    // the surfer, crouched; arms swap between two poses, a page each
    const pose = Math.floor(t / 2) % 2;
    const knees = [[-14, -26], [16, -28]], hips = [2, -40], neck = [10, -66], head = [15, -79];
    line(B([[-18, -7], knees[0], hips]), { w: 1.4 });
    line(B([[20, -7], knees[1], hips]), { w: 1.4 });
    shape(B([[-8, -46], [12, -46], [14, -34], [2, -30], [-10, -34]]), C.shorts, { wash: 0.8, scribble: 0.8 });
    shape(B([[-4, -44], [12, -46], [16, -64], [4, -68]]), C.sun, { wash: 0.85, scribble: 0.6 });
    const arms = pose ? [[[-12, -66], [-26, -74]], [[24, -62], [36, -54]]] : [[[-10, -60], [-26, -60]], [[24, -66], [38, -70]]];
    for (const [elbow, hand] of arms) {
      line(B([neck, elbow, hand]), { w: 1.3 });
      const [[hx, hy]] = B([hand]); ctx.fillStyle = C.skin; ctx.beginPath(); ctx.arc(hx, hy, pen * 1.6, 0, 7); ctx.fill(); ctx.strokeStyle = C.ink; ctx.lineWidth = pen * 0.7; ctx.stroke();
    }
    shape(B(ell(head[0], head[1], 9, 9, 12)), C.skin, { wash: 0.9, scribble: 0.4 });
    line(B([[8, -86], [14, -90], [20, -88], [24, -84]]), { c: C.hair, w: 1.6 });
    ctx.fillStyle = C.ink; const [[ex, ey]] = B([[18, -80]]); ctx.beginPath(); ctx.arc(ex, ey, pen * 0.7, 0, 7); ctx.fill();
  }

  function island(t) {
    const [ox, oy, k] = L.island, P = pts => place(pts, ox, oy, k);
    // a little splash of sea around it
    line(P([[-190, 4], [-160, -2], [-130, 4]]), { c: C.foam, w: 0.9, passes: 1 });
    line(P([[150, 6], [180, 0], [210, 6]]), { c: C.foam, w: 0.9, passes: 1 });
    // trunk and fronds; the fronds sway a page at a time
    const sway = [0, 0.05, 0.08, 0.05, 0, -0.04][Math.floor(t / 3) % 6];
    const trunk = chain(bez([30, -30], [60, -120], [50, -200], [92, -268], 8), bez([108, -264], [72, -200], [82, -120], [58, -30], 8));
    shape(P(trunk.concat([[30, -30]])), C.trunk, { angle: 1.3, wash: 0.6 });
    for (let i = 1; i < 6; i++) { const yy = -30 - i * 40, xx = 44 + i * 9; line(P([[xx - 10, yy], [xx + 14, yy - 6]]), { w: 0.7, passes: 1 }); }
    const top = [100, -268];
    const leaf = (a, len, droop) => {
      const c = Math.cos(a + sway), s = Math.sin(a + sway);
      const tipx = top[0] + c * len, tipy = top[1] + s * len + droop;
      const mx = top[0] + c * len * 0.5 - s * 18, my = top[1] + s * len * 0.5 - 22 + c * 6;
      const nx = top[0] + c * len * 0.55 + s * 16, ny = top[1] + s * len * 0.55 + 10;
      return chain(bez(top, [mx - 10, my], [mx + 10, my - 6], [tipx, tipy], 7), bez([tipx, tipy], [nx + 10, ny], [nx - 10, ny + 4], top, 7));
    };
    for (const [a, len, droop] of [[-2.7, 120, 40], [-1.9, 100, -10], [-1.1, 110, 0], [-0.3, 125, 45], [2.9, 105, 60], [0.5, 100, 70]]) shape(P(leaf(a, len, droop)), C.palm, { angle: a + 1.2, wash: 0.55 });
    for (const [cx, cy] of [[92, -258], [110, -254], [100, -246]]) shape(P(ell(cx, cy, 8, 8, 10)), '#7a4a26', { wash: 0.9, scribble: 0.6 });
    // sand
    const sand = chain(bez([-170, 6], [-120, -70], [110, -78], [180, 6], 14));
    shape(P(sand.concat([[-170, 6]])), C.sand, { angle: 0.3, wash: 0.65, scribble: 0.8, solid: true });
    // the ukulele player, sitting cross-legged
    const strum = Math.floor(t / 2) % 2;
    const bob = Math.floor(t / 4) % 2 ? -2 : 0;
    const G = pts => P(place(pts, -50, -46 + bob, 1));
    line(G([[-30, 2], [0, -12], [26, 2]]), { w: 1.6 });                        // crossed legs
    line(G([[-22, 2], [8, -10], [30, -2]]), { w: 1.6 });
    shape(G([[-20, -12], [20, -12], [16, -58], [-16, -58]]), C.coral, { wash: 0.85, scribble: 0.6 });   // shirt
    for (const [fx, fy] of [[-8, -24], [8, -40], [-6, -48], [10, -20]]) { ctx.fillStyle = '#fff'; const [[px, py]] = G([[fx, fy]]); ctx.beginPath(); ctx.arc(px, py, pen * 1.2, 0, 7); ctx.fill(); }
    shape(G(ell(0, -74, 15, 15, 14)), C.skin, { wash: 0.9, scribble: 0.4 });                           // head
    shape(G(chain(bez([-16, -76], [-18, -96], [16, -98], [16, -76], 7)).concat([[10, -86], [-4, -84], [-16, -76]])), C.hair, { wash: 0.9, scribble: 0.9 });
    ctx.fillStyle = C.ink; for (const ex of [-5, 6]) { const [[px, py]] = G([[ex, -73]]); ctx.beginPath(); ctx.arc(px, py, pen * 0.75, 0, 7); ctx.fill(); }
    line(G(bez([-6, -66], [-3, -62], [4, -62], [7, -66], 4)), { w: 0.8, passes: 1 });
    // ukulele across the lap: body to the right, neck up to the left
    const U = pts => G(place(pts, 10, -26, 1, -0.45));
    shape(U(ell(10, 0, 15, 12, 12)), '#d98b3a', { wash: 0.85, scribble: 0.7 });
    shape(U(ell(-8, 0, 11, 9, 10)), '#d98b3a', { wash: 0.85, scribble: 0.7 });
    shape(U([[-18, -3], [-62, -3], [-62, 3], [-18, 3]]), '#7a4a26', { wash: 0.9, scribble: 0.4 });
    shape(U(ell(2, 0, 4, 4, 8)), C.ink, { wash: 1, scribble: 0 });
    line(G([[-14, -52], [-42, -50], [-48, -42]]), { w: 1.3 });                 // fretting arm
    line(G([[14, -52], [24, -36], strum ? [16, -26] : [22, -18]]), { w: 1.3 }); // strumming arm
    // notes floating up and away
    for (let i = 0; i < 3; i++) {
      const age = (t + i * 9) % 27;
      if (age > 22) continue;
      const nx = 20 + age * 2.2 + Math.sin((age + i) * 0.6) * 10, ny = -70 - age * 5.5;
      ctx.globalAlpha = Math.min(1, (22 - age) / 6);
      const N = pts => G(place(pts, nx, ny, 1.1));
      shape(N(ell(0, 0, 5.5, 4.2, 10, -0.4)), C.ink, { wash: 1, scribble: 0 });
      line(N([[5, -1], [5, -22], [13, -16]]), { w: 1, passes: 1 });
      ctx.globalAlpha = 1;
    }
  }

  // The bottom of the page: the sea stops at a wobbly crayon edge and the paper takes over.
  function shore() {
    const edge = [];
    for (let x = -20; x <= W + 40; x += 30) edge.push([x, H - 18 + Math.sin(x / 41) * 5 + Math.sin(x / 13) * 1.5]);
    const pts = edge.concat([[W + 40, H + 30], [-20, H + 30]]);
    ctx.save(); trace(pts, pen * 0.3, true); ctx.fillStyle = C.paper; ctx.fill(); ctx.restore();
    line(edge, { w: 1.1 });
  }

  function gull(t) {
    const [gy] = L.gull, span = W + 160, x = ((t * 2.4) % span) - 80, y = gy + Math.sin(t * 0.2) * 8, s = pen * 5;
    const up = Math.floor(t / 2) % 2;
    line([[x - 2.4 * s, y - (up ? 1.6 : -0.4) * s], [x - 1.1 * s, y - (up ? 1.4 : 0.6) * s], [x, y], [x + 1.1 * s, y - (up ? 1.4 : 0.6) * s], [x + 2.4 * s, y - (up ? 1.6 : -0.4) * s]], { w: 1 });
  }

  // --- One page ---
  function draw() {
    if (!L) return;
    ctx.clearRect(0, 0, W, H);
    const t = frame, boil = t % 3;           // three wobbles, round and round, like a redrawn flipbook
    seed(boil * 97 + 1);
    // each cloud drifts across its own stretch of sky, clear of the words
    L.clouds.forEach(([fx, cy, k, from, to], i) => { const a = from * W - 160, span = to * W + 160 - a; cloud(a + (((fx * W - a + t * (0.9 + i * 0.4)) % span) + span) % span, cy, k); });
    sun(t);
    gull(t);
    seed(boil * 97 + 2); sea(t);
    seed(boil * 97 + 3); island(t);
    seed(boil * 97 + 4); wave(t);
    seed(boil * 97 + 5); shore();
    onFrame?.(frame);
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    if (now - last < 1000 / FPS) return;
    last = now; frame++; draw();
  }
  const play = () => { if (playing) return; playing = true; last = 0; raf = requestAnimationFrame(loop); };
  const pause = () => { playing = false; cancelAnimationFrame(raf); };

  new ResizeObserver(resize).observe(canvas);
  resize();
  return { play, pause, get playing() { return playing; }, draw, setFrame(f) { frame = f; draw(); } };
}
