// Serves the page on http://localhost:8000/154jasper/ pointed at `npm run dev`.
// The rewriting happens here so the published files never mention localhost.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../154jasper/", import.meta.url));
const API = "http://localhost:8787";
const TEST_SITE_KEY = "1x00000000000000000000AA"; // Cloudflare's always-pass key
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".webmanifest": "application/manifest+json" };

createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (path === "/" || path === "/154jasper") return res.writeHead(302, { location: "/154jasper/" }).end();
  const file = normalize(path.replace(/^\/154jasper\//, "")).replace(/^(\.\.[/\\])+/, "");
  const name = file === "." || file === "" ? "index.html" : file;
  try {
    let data = await readFile(ROOT + name);
    if (name === "index.html") data = String(data).replace(/connect-src [^;]+;/, `connect-src 'self' ${API};`);
    if (name === "config.js") {
      data = String(data).replace(/API_URL = ".*"/, `API_URL = "${API}"`)
        .replace(/TURNSTILE_SITE_KEY = ".*"/, `TURNSTILE_SITE_KEY = "${TEST_SITE_KEY}"`);
    }
    res.writeHead(200, { "content-type": TYPES[extname(name)] ?? "application/octet-stream", "cache-control": "no-store" }).end(data);
  } catch {
    res.writeHead(404).end("Not found");
  }
}).listen(8000, "127.0.0.1", () => console.log("http://localhost:8000/154jasper/"));
