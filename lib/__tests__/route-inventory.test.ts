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

const API_ROOT = path.join(process.cwd(), "app", "api");

function routeFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      found.push(...routeFiles(full));
    } else if (entry.name === "route.ts") {
      found.push(path.relative(process.cwd(), full).split(path.sep).join("/"));
    }
  }
  return found;
}

describe("route inventory", () => {
  const files = routeFiles(API_ROOT).sort();

  it("finds the routes (a walk that returns nothing must not pass)", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it("every route either composes the pipeline or is a listed exception", () => {
    const skipped = files.filter((file) => {
      if (OUTSIDE[file] !== undefined) return false;
      return !readFileSync(path.join(process.cwd(), file), "utf8").includes(
        '"@/lib/route-pipeline"',
      );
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
});
