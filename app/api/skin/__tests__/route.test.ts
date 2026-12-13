import { afterEach, describe, expect, it, vi } from "vitest";

// `connection()` only exists inside a real request scope; in a unit test it is
// a no-op that stands in for "this route is dynamic" (same shim as /api/ready).
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => undefined) };
});

import { NextRequest } from "next/server";
import { GET } from "@/app/api/skin/route";

// GET /api/skin — the QA/preview switch. It is deliberately outside the Ordo
// pipeline: it calls no upstream, needs no session, and its only job is to set
// one httpOnly cookie and redirect to a same-origin path.

const COOKIE = "ordo_skin";
const PREVIEW = "NEXT_PUBLIC_SKIN_PREVIEW";

function request(path: string): NextRequest {
  return new NextRequest(new URL(path, "https://app.example.test"));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/skin", () => {
  it("404s when the preview flag is off", async () => {
    vi.stubEnv(PREVIEW, "0");

    const res = await GET(request("/api/skin?name=beui&next=/"));

    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("sets the httpOnly pinned cookie and redirects to next", async () => {
    vi.stubEnv(PREVIEW, "1");

    const res = await GET(request("/api/skin?name=beui&next=/"));

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://app.example.test/");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${COOKIE}=beui`);
    expect(cookie.toLowerCase()).toContain("httponly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
    expect(cookie.toLowerCase()).toContain("path=/");
    expect(cookie.toLowerCase()).toContain("max-age=2592000");
  });

  it.each(["//evil.example", "https://evil.example", "\\evil.example"])(
    "refuses a next that escapes the origin: %s",
    async (evil) => {
      vi.stubEnv(PREVIEW, "1");

      const res = await GET(
        request(`/api/skin?name=beui&next=${encodeURIComponent(evil)}`),
      );

      // The cookie still flips the preview; the redirect must stay local.
      expect(res.headers.get("set-cookie") ?? "").toContain(`${COOKIE}=beui`);
      expect(res.headers.get("location")).toBe("https://app.example.test/");
    },
  );

  it("ignores an unknown skin name", async () => {
    vi.stubEnv(PREVIEW, "1");

    const res = await GET(request("/api/skin?name=not-a-skin&next=/"));

    expect(res.status).toBe(307);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("location")).toBe("https://app.example.test/");
  });
});
