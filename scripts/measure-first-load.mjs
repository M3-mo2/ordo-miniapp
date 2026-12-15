// Measure the JavaScript the `/` route loads before the app is interactive.
//
//   node scripts/measure-first-load.mjs [--budget <KB gz>]
//
// `next build` (Turbopack) does not print per-route JS sizes, so this reads the
// prerendered `/.next/server/app/index.html` and sums every local JS chunk that
// document loads: the `<script>` tags for the runtime/page and the
// `<link rel=preload as=script>` hint. Chunks behind a dynamic import are not in
// that HTML, so they are (correctly) not counted — that is the point of the
// first-load budget.
//
// Sizes are gzipped at level 9, the same archive-ish number used in the review,
// not the server's negotiated compression. `noModule` scripts are skipped: a
// modern browser never executes them.
//
// Run it after `npm run build`. The budget is a ceiling, not a target: raise it
// deliberately (and say why in the commit) when a new feature genuinely needs
// the bytes.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML_PATH = join(ROOT, ".next/server/app/index.html");

/**
 * Documented first-load ceiling for `/`, in KB gzipped, including the vendored
 * Telegram SDK. The 200 KB app-only ceiling becomes ~219.5 KB once the SDK
 * (`public/telegram-web-app.js`, 20.4 KB gz, loaded `beforeInteractive` on first
 * paint) is counted honestly; the owner's approved ceiling is 220 KB. Do not
 * lower it by excluding bytes the browser really loads.
 */
const DEFAULT_BUDGET_KB = 220;

function fail(message) {
  console.error(`measure-first-load: ${message}`);
  process.exit(1);
}

function budgetFromArgs(argv) {
  const flag = argv.indexOf("--budget");
  if (flag === -1) return DEFAULT_BUDGET_KB;
  const raw = argv[flag + 1];
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    fail(`--budget needs a positive number of KB, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function scriptUrls(html) {
  const urls = new Set();

  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (/\bnoModule\b/i.test(tag)) continue;
    const src = /\bsrc="([^"]+)"/i.exec(tag)?.[1];
    // Any local script the initial document loads counts — including the
    // vendored Telegram SDK under `public/`, not only the Next chunks.
    if (src && src.startsWith("/") && src.endsWith(".js")) {
      urls.add(src);
    }
  }

  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel="([^"]+)"/i.exec(tag)?.[1];
    const as = /\bas="([^"]+)"/i.exec(tag)?.[1];
    const href = /\bhref="([^"]+)"/i.exec(tag)?.[1];
    if (
      rel === "preload" &&
      as === "script" &&
      href &&
      href.startsWith("/") &&
      href.endsWith(".js")
    ) {
      urls.add(href);
    }
  }

  return [...urls].sort();
}

function bytesFor(url) {
  const path = url.startsWith("/_next/")
    ? join(ROOT, url.replace(/^\/_next\//, ".next/"))
    : join(ROOT, "public", url.replace(/^\//, ""));
  if (!existsSync(path)) fail(`missing chunk ${url} (expected at ${path})`);
  return readFileSync(path);
}

/** The one non-Next script on the critical path (served from `public/`). */
function isTelegramSdk(url) {
  return url === "/telegram-web-app.js";
}

const budgetKb = budgetFromArgs(process.argv);

if (!existsSync(HTML_PATH)) {
  fail("no built `/` page; run `npm run build` first");
}

const urls = scriptUrls(readFileSync(HTML_PATH, "utf8"));
if (urls.length === 0) fail("no JS chunks found in the built `/` page");

let raw = 0;
let gzipped = 0;
let sdkRaw = 0;
let sdkGzipped = 0;
let sdkChunks = 0;
for (const url of urls) {
  const bytes = bytesFor(url);
  const gz = gzipSync(bytes, { level: 9 }).length;
  raw += bytes.length;
  gzipped += gz;
  if (isTelegramSdk(url)) {
    sdkRaw += bytes.length;
    sdkGzipped += gz;
    sdkChunks += 1;
  }
}

const rawKb = raw / 1024;
const gzipKb = gzipped / 1024;
const appKb = (gzipped - sdkGzipped) / 1024;
const appRawKb = (raw - sdkRaw) / 1024;
const summary =
  `first-load JS: ${gzipKb.toFixed(1)} KB gz ` +
  `(${rawKb.toFixed(1)} KB raw), chunks: ${urls.length}`;

console.log(summary);
console.log(
  `  app chunks: ${appKb.toFixed(1)} KB gz ` +
    `(${appRawKb.toFixed(1)} KB raw), ${urls.length - sdkChunks} chunks`,
);
console.log(
  `  telegram sdk: ${(sdkGzipped / 1024).toFixed(1)} KB gz ` +
    `(${(sdkRaw / 1024).toFixed(1)} KB raw), ${sdkChunks} chunk${sdkChunks === 1 ? "" : "s"}`,
);
console.log(
  `budget: ${budgetKb.toFixed(1)} KB gz — ` +
    (gzipKb <= budgetKb ? "PASS" : "FAIL"),
);

if (gzipKb > budgetKb) {
  console.error(
    `measure-first-load: over budget by ${(gzipKb - budgetKb).toFixed(1)} KB gz`,
  );
  for (const url of urls) {
    const bytes = bytesFor(url);
    console.error(
      `  ${url} ${(bytes.length / 1024).toFixed(1)} KB raw, ` +
        `${(gzipSync(bytes, { level: 9 }).length / 1024).toFixed(1)} KB gz`,
    );
  }
  process.exit(1);
}
