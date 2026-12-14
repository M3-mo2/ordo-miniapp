// D12 — refuse to serve a production build whose CSP has no inline hashes.
//
// `next build` freezes the security headers into `.next/routes-manifest.json`
// before Next emits its inline bootstrap scripts. The exact `sha256-…` tokens
// are added afterwards by `scripts/apply-csp-hashes.mjs` (npm's `postbuild`
// hook). A build that skips that step ships `script-src 'self'` with no hashes:
// every boot script is blocked, the SDK never runs, and the body is blank.
//
// `instrumentation.ts` calls this at server start. It is deliberately a start
// check, not a build check: the build itself cannot know the hashes yet, and
// Next skips instrumentation during `next build` anyway. In development (or a
// test) the unhashed policy is legitimate and the check is a no-op.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Header = { key?: unknown; value?: unknown };

type Manifest = {
  headers?: Array<{ source?: unknown; headers?: Header[] }>;
};

/** The enforcing CSP value from a routes manifest, or `null` when absent. */
export function cspHeaderFromManifest(manifest: unknown): string | null {
  if (typeof manifest !== "object" || manifest === null) return null;
  const headers = (manifest as Manifest).headers;
  if (!Array.isArray(headers)) return null;
  const catchAll = headers.find((entry) => entry?.source === "/(.*)");
  if (!catchAll || !Array.isArray(catchAll.headers)) return null;
  const csp = catchAll.headers.find(
    (header) =>
      typeof header?.key === "string" &&
      header.key.toLowerCase() === "content-security-policy",
  );
  return typeof csp?.value === "string" ? csp.value : null;
}

/** True when the policy's `script-src` already carries a SHA-256 hash token. */
export function cspHasScriptHashes(csp: string | null): boolean {
  if (csp === null) return false;
  const script = csp
    .split(";")
    .map((directive) => directive.trim())
    .find((directive) => /^script-src(\s|$)/.test(directive));
  if (script === undefined) return false;
  return /'sha256-[A-Za-z0-9+/]+=*'/.test(script);
}

export type CspGuardOptions = {
  cwd?: string;
  /** The launched entry file (`node app/server.js` in the standalone bundle). */
  entry?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  read?: (path: string) => string;
};

/**
 * The places a routes manifest can live depending on how the app was launched:
 * `next start` from the repo root, the standalone bundle (`app/.next/…`), or
 * `node app/server.js` (the manifest next to the entry file).
 */
export function cspManifestCandidates(
  cwd = process.cwd(),
  entry = process.argv[1],
): string[] {
  const candidates = [
    join(cwd, ".next/routes-manifest.json"),
    join(cwd, ".next/standalone/.next/routes-manifest.json"),
    join(cwd, "app/.next/routes-manifest.json"),
  ];
  if (entry) {
    candidates.push(join(dirname(entry), ".next/routes-manifest.json"));
  }
  return [...new Set(candidates)];
}

/**
 * Throws in production when no readable routes manifest carries a hashed
 * `script-src`. Returns silently in every other environment.
 */
export function assertProductionCspHashes(options: CspGuardOptions = {}): void {
  const env = options.env ?? process.env;
  if (env.NODE_ENV !== "production") return;
  // Next does not run `register()` during the build, but a direct caller may:
  // the hashes arrive from `postbuild`, so the build phase must pass.
  if (env.NEXT_PHASE === "phase-production-build") return;

  const exists = options.exists ?? existsSync;
  const read = options.read ?? ((path: string) => readFileSync(path, "utf8"));
  const candidates = cspManifestCandidates(options.cwd, options.entry);

  let foundManifest = false;
  for (const path of candidates) {
    if (!exists(path)) continue;
    foundManifest = true;
    let manifest: unknown;
    try {
      manifest = JSON.parse(read(path));
    } catch {
      continue;
    }
    if (cspHasScriptHashes(cspHeaderFromManifest(manifest))) return;
  }

  throw new Error(
    foundManifest
      ? "production CSP has no inline-script hashes; run `npm run build` (its postbuild applies scripts/apply-csp-hashes.mjs), not `next build` alone"
      : "cannot verify the production CSP: no routes manifest was found; build with `npm run build`",
  );
}
