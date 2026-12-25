// Installs the published firmware on the Atom over USB, using Espressif's own flashing library.
// The files hold no secrets. The Atom's settings sit in a part of its memory this never writes to.
const DIR = "firmware/";
const FASTER = 460800; // 1500000 also works on many cables, but not on all

const broken = () => Object.assign(new Error("download"), { code: "download" });

/** Downloads everything and checks it against the manifest, before the Atom is touched. */
async function download() {
  const get = async (name) => {
    const res = await fetch(DIR + name, { cache: "no-cache" }).catch(() => null);
    if (!res?.ok) throw broken();
    return res;
  };
  const { parts } = await (await get("manifest.json")).json();
  return Promise.all(parts.map(async ({ file, address, sha256 }) => {
    const bytes = new Uint8Array(await (await get(file)).arrayBuffer());
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") !== sha256) throw broken();
    let data = ""; // the library wants one character per byte
    for (let i = 0; i < bytes.length; i += 8192) data += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { data, address };
  }));
}

// The chip only speaks MD5, which browsers don't offer. It catches cable errors here, not attackers.
const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
export function md5(text) {
  const n = text.length;
  const bytes = new Uint8Array(((n + 72) >> 6) << 6);
  for (let i = 0; i < n; i++) bytes[i] = text.charCodeAt(i);
  bytes[n] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, n * 8, true);
  const sum = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let at = 0; at < bytes.length; at += 64) {
    let [a, b, c, d] = sum;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round];
      const word = [i, 5 * i + 1, 3 * i + 5, 7 * i][round] % 16;
      const x = (a + f + SINES[i] + view.getInt32(at + word * 4, true)) | 0;
      const s = SHIFTS[round * 4 + (i % 4)];
      [a, d, c, b] = [d, c, b, (b + ((x << s) | (x >>> (32 - s)))) | 0];
    }
    [a, b, c, d].forEach((v, i) => { sum[i] = (sum[i] + v) | 0; });
  }
  const out = new DataView(new ArrayBuffer(16));
  sum.forEach((v, i) => out.setInt32(i * 4, v, true));
  return Array.from(new Uint8Array(out.buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Pulses the reset line. The library's own hard_reset only releases it, so the chip would stay in flashing mode. */
async function restart(transport) {
  await transport.setDTR(false);
  await transport.setRTS(true);
  await transport.sleep(100);
  await transport.setRTS(false);
}

/** Flashes the Atom on this closed serial port and restarts it. */
export async function flashAtom(port, onprogress) {
  const [fileArray, { ESPLoader, Transport }] = await Promise.all([download(), import("./vendor/esptool-js.js")]);
  const total = fileArray.reduce((n, f) => n + f.data.length, 0);
  const transport = new Transport(port);
  try {
    const loader = new ESPLoader({ transport, baudrate: FASTER, terminal: { clean() {}, write() {}, writeLine() {} } });
    await loader.main();
    if (loader.chip.CHIP_NAME !== "ESP32") throw new Error(`Not an Atom Lite: ${loader.chip.CHIP_NAME}`);
    await loader.writeFlash({
      fileArray, flashSize: "keep", flashMode: "keep", flashFreq: "keep", eraseAll: false, compress: true,
      calculateMD5Hash: md5, // the chip reads back what it stored and compares
      reportProgress: (i, written, size) => {
        const before = fileArray.slice(0, i).reduce((n, f) => n + f.data.length, 0);
        onprogress(Math.floor(((before + (written / size) * fileArray[i].data.length) / total) * 100));
      },
    });
  } finally {
    await restart(transport).catch(() => {});
    await transport.disconnect().catch(() => {});
  }
}
