// The inventory: the pipeline is only a fix if the next route cannot skip it.
//
// `lib/route-pipeline.ts` owns the order, and `eslint.config.mjs` refuses the
// steps to a handler that imports them by name. Neither stops a *new* route
// from being written with its own order and no imports at all — which is
// precisely how `app/api/csp-report/route.ts` appeared during the audit: a new
// route, a new pipeline, nobody pointing it at the helper.
//
// So this test is the missing half. Every `app/api/**/route.ts` either imports
// the pipeline or is named below with a reason. Adding a route that hand-rolls
// its own order fails here, in CI, before it can pass review.
//
// It reads import *declarations*, not the file text. A route whose comment
// mentions `@/lib/route-pipeline`, or that imports only an incidental export
// (`NO_STORE`) and then hand-rolls the order, does not count as composing it —
// the first version of this test could be satisfied by a comment, which is the
// same class of mistake as the prose-only rules the audit found.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** Routes that are deliberately outside the pipeline, and why. */
const OUTSIDE: Record<string, string> = {
  "app/api/csp-report/route.ts":
    "CSP sink: raw bytes with its own 2 KB output budget, no session, no cid; " +
    "it answers 204 to everything so it can never become a backpressure signal (N11/N13).",
  "app/api/ready/route.ts":
    "readiness probe: reads environment variables only, no session, no body, " +
    "GET-only inside the healthcheck window (READY-ROUTE-SPEC).",
  "app/api/health/route.ts":
    "liveness probe: returns a constant, has no cookie and calls nothing.",
};

/** The exports that *are* the pipeline: a handler built by one of these. */
const ENTRY_POINTS = [
  "withRoute",
  "withPublicRoute",
  "proxyJson",
  "proxyJsonForCid",
  "proxyJsonForTurn",
];

// Next serves a handler from `route.ts`, `route.js`, `route.tsx` or
// `route.jsx`. The walk only knew `route.ts`, so a hand-rolled `route.js` was
// invisible to the inventory *and* to boundary 1 of the eslint config — probed:
// a JS route importing `readSession` relatively linted clean and passed here.
const ROUTE_FILES = new Set(["route.ts", "route.js", "route.tsx", "route.jsx"]);

const API_ROOT = path.join(process.cwd(), "app", "api");

function routeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      found.push(...routeFiles(full));
    } else if (ROUTE_FILES.has(entry.name)) {
      found.push(path.relative(process.cwd(), full).split(path.sep).join("/"));
    }
  }
  return found;
}

function isPipelineModule(specifier: string): boolean {
  return specifier === "@/lib/route-pipeline" || /(^|\/)lib\/route-pipeline$/.test(specifier);
}

const IMPORT_DECL = /^[ \t]*import\s+(?!\()([^;]*?)\s+from\s*["']([^"']+)["']/gm;

/**
 * True when the source imports the pipeline and takes at least one entry point
 * from it — by name or as a namespace. `import { NO_STORE }` alone is not
 * composing the pipeline, and neither is a comment that names it.
 */
function composesPipeline(source: string): boolean {
  for (const match of source.matchAll(IMPORT_DECL)) {
    const clause = match[1] ?? "";
    const specifier = match[2] ?? "";
    if (!isPipelineModule(specifier)) continue;
    // A type-only import is erased before the module runs, so it cannot be the
    // thing that builds the handler: `import type { withRoute } from ...` plus a
    // hand-rolled `export const POST` passed this test and eslint (probed).
    if (/^type\s/.test(clause.trim())) continue;
    if (/^\*\s+as\s+\w+$/.test(clause.trim())) return true;
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (!braces) continue;
    const names = (braces[1] ?? "")
      .split(",")
      .map((part) => part.trim().split(/\s+as\s+/)[0]?.trim())
      .filter((name): name is string => Boolean(name));
    if (names.some((name) => ENTRY_POINTS.includes(name))) return true;
  }
  return false;
}

describe("route inventory", () => {
  const files = routeFiles(API_ROOT).sort();

  it("finds the routes (a walk that returns nothing must not pass)", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it("every route either composes the pipeline or is a listed exception", () => {
    const skipped = files.filter((file) => {
      if (OUTSIDE[file] !== undefined) return false;
      return !composesPipeline(readFileSync(path.join(process.cwd(), file), "utf8"));
    });
    // Named in full so the failure says which route and what to do about it.
    expect(skipped).toEqual([]);
  });

  it("every exception still exists (a rename must not inherit a licence)", () => {
    const stale = Object.keys(OUTSIDE).filter((file) => !files.includes(file));
    expect(stale).toEqual([]);
  });

  it("every exception carries a reason, not just a name", () => {
    for (const [file, reason] of Object.entries(OUTSIDE)) {
      expect(reason.length, file).toBeGreaterThan(40);
    }
  });

  // The matcher is the test; these pin it so a later "simplification" back to a
  // substring match fails here rather than in review.
  describe("composesPipeline", () => {
    it("accepts a named entry point, alias or relative path", () => {
      const alias = 'import { withRoute } from "@/lib/route-pipeline";';
      const relative =
        'import { NO_STORE } from "@/lib/route-pipeline";\n' +
        'import { proxyJson } from "../../lib/route-pipeline";';
      expect(composesPipeline(alias)).toBe(true);
      expect(composesPipeline(relative)).toBe(true);
    });

    it("accepts a namespace import of the module", () => {
      expect(composesPipeline('import * as pipeline from "@/lib/route-pipeline";')).toBe(true);
    });

    it("rejects a comment that merely names the module", () => {
      const source =
        '// The order lives in "@/lib/route-pipeline".\n' +
        'import { NextRequest } from "next/server";\n' +
        "export const POST = (r: NextRequest) => r.text();";
      expect(composesPipeline(source)).toBe(false);
    });

    it("rejects an incidental export from the module", () => {
      expect(composesPipeline('import { NO_STORE } from "@/lib/route-pipeline";')).toBe(false);
    });

    it("rejects a type-only import (it is erased, so it builds nothing)", () => {
      expect(composesPipeline('import type { withRoute } from "@/lib/route-pipeline";')).toBe(false);
      expect(composesPipeline('import { type withRoute } from "@/lib/route-pipeline";')).toBe(false);
    });

    it("rejects a dynamic import (a route cannot be shown to compose it from source)", () => {
      expect(composesPipeline('const p = await import("@/lib/route-pipeline");')).toBe(false);
    });
  });
});
