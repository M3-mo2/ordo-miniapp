// GET /api/ready — readiness probe: "is this container configured well enough
// to take traffic". Distinct from `/api/health`, which stays a constant-200
// liveness probe and deliberately never calls Ordo.
//
// Why this exists: nothing currently fails a deploy that boots with a missing
// secret. `/api/health` returns `{ok:true}` unconditionally, so Railway's
// healthcheck goes green while every request 500s.
//
// Contract (READY-ROUTE-SPEC.md):
// - 200 only when every required variable is present and non-empty. In
//   production that includes `APP_ORIGIN`: unset, the CSRF guard (`isOwnOrigin`
//   in lib/route-helpers.ts) silently degrades to the request's `Host`, which is
//   attacker-controlled behind a proxy, so a container must not be declared
//   ready while the pin is off. Dev and test stay unpinned on purpose.
// - 503 otherwise, naming the missing variables and never their values.
// - `Cache-Control: no-store` on every branch, so a stale snapshot can never
//   report a readiness that is no longer true.
// - GET only, no side effects: this runs inside a healthcheck window.
//
// `?deep=1` (an authenticated Ordo probe behind a 2s timeout) is deliberately
// NOT implemented yet. It needs a confirmed cheap authenticated Ordo endpoint;
// pointing it at a guessed path would produce false outages, and an upstream
// failure must never be part of the deploy healthcheck anyway.
//
// Dynamic rendering: this project runs `cacheComponents: true`, and Next 16
// rejects the old `export const dynamic` / `revalidate` route-segment config
// outright ("not compatible with nextConfig.cacheComponents" — this route
// failed the CI build once for exactly that). `await connection()` is the
// supported way to say "never prerender this": without it, a handler that reads
// no request data can be emitted as static content and would then report a
// readiness frozen at build time, which is worse than no probe at all.

import { connection, NextResponse } from "next/server";

/**
 * Allow-list, never an iteration over `process.env`: a legitimately absent
 * optional variable must not fail readiness.
 */
const REQUIRED_ENV = ["ORDO_API_URL", "ORDO_API_KEY"] as const;

/**
 * Required only when `NODE_ENV === "production"`. Read at call time, not at
 * module load: a module-level decision would freeze whatever the build machine
 * had, and the healthcheck runs in the deployed container.
 */
const REQUIRED_ENV_IN_PRODUCTION = ["APP_ORIGIN"] as const;

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET() {
  // Opts this route into dynamic rendering; must be awaited before any response
  // is constructed.
  await connection();

  const required =
    process.env.NODE_ENV === "production"
      ? [...REQUIRED_ENV, ...REQUIRED_ENV_IN_PRODUCTION]
      : REQUIRED_ENV;
  const missing = required.filter((name) => !process.env[name]?.trim());

  if (missing.length > 0) {
    return NextResponse.json({ ready: false, missing }, { status: 503, headers: NO_STORE });
  }

  return NextResponse.json({ ready: true, checks: { env: "ok" } }, { headers: NO_STORE });
}
