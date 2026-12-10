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
 * Documented first-load ceiling for `/`, in KB gzipped. The lazy Markdown/Shiki
 * split measured 175.3 KB; 200 KB leaves room for small shell changes and
 * fails if the engine (or another heavy dependency) creeps back into the route.
 */
const DEFAULT_BUDGET_KB = 200;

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
    if (src && src.startsWith("/_next/static/chunks/") && src.endsWith(".js")) {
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
      href.startsWith("/_next/static/chunks/") &&
      href.endsWith(".js")
    ) {
      urls.add(href);
    }
  }

  return [...urls].sort();
}

function bytesFor(url) {
  const path = join(ROOT, url.replace(/^\/_next\//, ".next/"));
  if (!existsSync(path)) fail(`missing chunk ${url} (expected at ${path})`);
  return readFileSync(path);
}

const budgetKb = budgetFromArgs(process.argv);

if (!existsSync(HTML_PATH)) {
  fail("no built `/` page; run `npm run build` first");
}

const urls = scriptUrls(readFileSync(HTML_PATH, "utf8"));
if (urls.length === 0) fail("no JS chunks found in the built `/` page");

let raw = 0;
let gzipped = 0;
for (const url of urls) {
  const bytes = bytesFor(url);
  raw += bytes.length;
  gzipped += gzipSync(bytes, { level: 9 }).length;
}

const rawKb = raw / 1024;
const gzipKb = gzipped / 1024;
const summary =
  `first-load JS: ${gzipKb.toFixed(1)} KB gz ` +
  `(${rawKb.toFixed(1)} KB raw), chunks: ${urls.length}`;

console.log(summary);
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
