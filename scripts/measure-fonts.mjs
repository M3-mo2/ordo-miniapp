import {
  existsSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HTML_PATH = join(ROOT, ".next/server/app/index.html");
const CSS_DIR = join(ROOT, ".next/static/chunks");

export function fontPreloadUrls(html) {
  const urls = new Set();

  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel="preload"/i.test(tag);
    const as = /\bas="font"/i.test(tag);
    const href = /\bhref="([^"]+)"/i.exec(tag)?.[1];
    if (rel && as && href) urls.add(href);
  }

  for (const [hint] of html.matchAll(/:HL\[[^\]]*woff2[^\]]*\]/gi)) {
    const href = /["\\]+([^"\\]+\.woff2)/i.exec(hint)?.[1];
    if (href) urls.add(href.startsWith("/") ? href : `/${href}`);
  }

  return [...urls].sort();
}

export function parseFontFaces(css) {
  const faces = [];
  for (const [block] of css.matchAll(/@font-face\s*\{[^}]*\}/gi)) {
    const family = /font-family\s*:\s*([^;]+);/i.exec(block)?.[1]?.trim();
    const weight = /font-weight\s*:\s*([^;]+);/i.exec(block)?.[1]?.trim();
    const url = /url\(\s*([^)]+\.woff2)\s*\)/i.exec(block)?.[1]?.replace(/['"]/g, "");
    const unicodeRange = /unicode-range\s*:\s*([^;}]+)/i.exec(block)?.[1]?.trim();
    if (!url) continue;
    faces.push({
      file: basename(url),
      family,
      weight: weight ?? "400",
      unicodeRange: unicodeRange ?? "",
    });
  }
  return faces;
}

export function classifySubset(unicodeRange) {
  if (/U\+6\?\?|U\+750|U\+FB50|U\+FE70/i.test(unicodeRange)) return "arabic";
  if (/U\+\?\?/i.test(unicodeRange)) return "latin";
  return "other";
}

export function summarizePreloads(urls, faces, sizeFor) {
  return urls.map((url) => {
    const file = basename(url);
    const face = faces.find((candidate) => candidate.file === file);
    let bytes;
    try {
      bytes = sizeFor(url);
    } catch {
      bytes = null;
    }
    return {
      url,
      file,
      bytes,
      family: face?.family ?? "unknown",
      weight: face?.weight ?? "unknown",
      subset: face ? classifySubset(face.unicodeRange) : "unknown",
    };
  });
}

function loadFaces() {
  if (!existsSync(CSS_DIR)) return [];
  const faces = [];
  for (const name of readdirSync(CSS_DIR)) {
    if (!name.endsWith(".css")) continue;
    faces.push(...parseFontFaces(readFileSync(join(CSS_DIR, name), "utf8")));
  }
  return faces;
}

function main() {
  if (!existsSync(HTML_PATH)) {
    console.error("measure-fonts: no built `/` page; run `npm run build` first");
    process.exit(1);
  }

  const html = readFileSync(HTML_PATH, "utf8");
  const urls = fontPreloadUrls(html);
  const faces = loadFaces();

  if (urls.length === 0) {
    console.error("measure-fonts: no font preloads found in the built `/` page");
    process.exit(1);
  }

  const rows = summarizePreloads(urls, faces, (url) => {
    const path = join(ROOT, url.replace(/^\/_next\//, ".next/"));
    if (!existsSync(path)) throw new Error(`missing font ${url}`);
    return readFileSync(path).length;
  });

  let total = 0;
  for (const row of rows) {
    total += row.bytes ?? 0;
    const size = row.bytes === null ? "missing" : `${(row.bytes / 1024).toFixed(1)} KiB`;
    console.log(`${size.padStart(12)}  ${row.family} ${row.weight} ${row.subset}  ${row.url}`);
  }

  const fileCount = rows.length;
  const kib = total / 1024;
  console.log("");
  console.log(`preloaded fonts: ${fileCount} files, ${kib.toFixed(1)} KiB`);
  console.log(`subsets: ${[...new Set(rows.map((row) => row.subset))].sort().join(", ")}`);
  console.log(`weights: ${[...new Set(rows.map((row) => row.weight))].sort().join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
