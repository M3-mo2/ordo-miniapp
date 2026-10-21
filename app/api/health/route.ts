// GET /api/health — Railway healthcheck. No auth and no Ordo call: it only
// proves the Next.js process is up and serving requests (Task 5 brief).

import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json({ ok: true });
}
