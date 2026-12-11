// GET /api/health — Railway healthcheck. No auth and no Ordo call: it only
// proves the Next.js process is up and serving requests (Task 5 brief).

import { NextResponse } from "next/server";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export function GET() {
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
