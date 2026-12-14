// Fill the enforcing CSP's script/style hashes after `next build`.
//
// `next.config.ts` runs before Next emits its HTML, so it cannot know the bytes
// of the inline bootstrap scripts it is about to write. Next freezes headers
// into `.next/routes-manifest.json` at build time, which means the hash list
// also cannot be computed lazily at `next start`. This npm `postbuild` step
// reads the built HTML, hashes every inline <script>/<style>, and rewrites the
// header in both the normal and standalone manifests with the shared builder.
//
// A static hash-based policy is what keeps `/` prerendered (and inside the
// first-load budget): a nonce would force dynamic rendering.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildEnforcedCsp } from "../lib/security-headers.ts";

const ROOT = process.cwd();
const APP_DIR = join(ROOT, ".next/server/app");
const MANIFESTS = [
  join(ROOT, ".next/routes-manifest.json"),
  join(ROOT, ".next/standalone/.next/routes-manifest.json"),
];

function htmlFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...htmlFiles(full));
    else if (entry.name.endsWith(".html")) files.push(full);
  }
  return files;
}

function hashTokens(source, tag) {
  const tokens = new Set();
  const tags = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, "gi");
  for (const [, attrs, body] of source.matchAll(tags)) {
    if (tag === "script" && /\bsrc=/i.test(attrs)) continue;
    if (body.length === 0) continue;
    const digest = createHash("sha256").update(body).digest("base64");
    tokens.add(`'sha256-${digest}'`);
  }
  return [...tokens];
}

if (!existsSync(APP_DIR)) {
  console.error(`apply-csp-hashes: ${APP_DIR} is missing; run next build first`);
  process.exit(1);
}

const scriptHashes = new Set();
const styleHashes = new Set();
for (const file of htmlFiles(APP_DIR)) {
  const html = readFileSync(file, "utf8");
  for (const token of hashTokens(html, "script")) scriptHashes.add(token);
  for (const token of hashTokens(html, "style")) styleHashes.add(token);
}

if (scriptHashes.size === 0) {
  console.error("apply-csp-hashes: no inline scripts found in the built HTML");
  process.exit(1);
}

const pinnedOrigin = (process.env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
const reportUrl = /^https?:\/\//i.test(pinnedOrigin)
  ? `${pinnedOrigin}/api/csp-report`
  : null;

const policy = buildEnforcedCsp({
  inlineScriptHashes: [...scriptHashes],
  inlineStyleHashes: [...styleHashes],
  reportUrl,
});

let updated = 0;
for (const manifestPath of MANIFESTS) {
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const catchAll = manifest.headers?.find((entry) => entry.source === "/(.*)");
  if (!catchAll) continue;

  catchAll.headers = catchAll.headers.filter(
    (header) =>
      header.key !== "Content-Security-Policy" &&
      header.key !== "Content-Security-Policy-Report-Only",
  );
  catchAll.headers.unshift({
    key: "Content-Security-Policy",
    value: policy,
  });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  updated += 1;
}

if (updated === 0) {
  console.error("apply-csp-hashes: no routes manifest was updated");
  process.exit(1);
}

console.log(
  `apply-csp-hashes: ${scriptHashes.size} script + ${styleHashes.size} style hash(es) in ${updated} manifest(s)`,
);
