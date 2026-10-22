import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import {
  SESSION_COOKIE,
  clearSessionCookie,
  readSession,
  setSessionCookie,
} from "@/lib/session";

// `lib/session.ts` is the only place that knows the cookie name and flags
// (docs/miniapp-api.md §1: the backend stores the Ordo session token in an
// httpOnly cookie). These tests pin the name and every flag so a later change
// cannot silently weaken the cookie.

function requestWithCookie(cookie?: string): NextRequest {
  return new NextRequest(
    "http://localhost/api/session",
    cookie ? { headers: { cookie } } : undefined,
  );
}

describe("SESSION_COOKIE", () => {
  it("names the cookie ordo_session", () => {
    expect(SESSION_COOKIE).toBe("ordo_session");
  });
});

describe("readSession", () => {
  it("readSession returns the token from the request cookie", () => {
    expect(readSession(requestWithCookie("ordo_session=signed.token"))).toBe("signed.token");
  });

  it("readSession returns null when the cookie is absent", () => {
    expect(readSession(requestWithCookie())).toBeNull();
  });

  it("ignores unrelated cookies", () => {
    expect(readSession(requestWithCookie("theme=dark"))).toBeNull();
  });
});

describe("setSessionCookie", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sets an httpOnly, SameSite=None, Secure, path-scoped cookie with the 7-day maxAge", () => {
    const res = NextResponse.json({});
    setSessionCookie(res, "signed.token");

    const cookie = res.cookies.get(SESSION_COOKIE);
    expect(cookie?.value).toBe("signed.token");
    expect(cookie?.httpOnly).toBe(true);
    // SameSite=None is what lets the cookie survive Telegram's cross-site
    // iframe; it REQUIRES Secure.
    expect(cookie?.sameSite).toBe("none");
    expect(cookie?.secure).toBe(true);
    expect(cookie?.path).toBe("/");
    expect(cookie?.maxAge).toBe(7 * 24 * 3600);

    const header = res.headers.get("set-cookie") ?? "";
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=none");
    expect(header).toContain("Secure");
    expect(header).toContain("Max-Age=604800");
  });

  it("keeps the cookie Secure regardless of NODE_ENV", () => {
    // SameSite=None is rejected by browsers unless it is also Secure, so the
    // flag can never be conditional on the environment.
    for (const env of ["production", "development", "test"]) {
      vi.stubEnv("NODE_ENV", env);
      const res = NextResponse.json({});
      setSessionCookie(res, "signed.token");
      expect(res.cookies.get(SESSION_COOKIE)?.secure, env).toBe(true);
      expect(res.cookies.get(SESSION_COOKIE)?.sameSite, env).toBe("none");
    }
  });
});

describe("clearSessionCookie", () => {
  it("expires the cookie", () => {
    const res = NextResponse.json({});
    setSessionCookie(res, "signed.token");
    clearSessionCookie(res);
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBe("");
  });

  it("deletes with the same SameSite/Secure/Path it was set with", () => {
    const res = NextResponse.json({});
    clearSessionCookie(res);

    const header = res.headers.get("set-cookie") ?? "";
    // A bare delete (Path only, default Lax) can be rejected by the cross-site
    // Telegram iframe, leaving a stale token; the flags must mirror the set.
    expect(header).toContain("SameSite=none");
    expect(header).toContain("Secure");
    expect(header).toContain("Path=/");
    // No Max-Age: it would override Expires=Date(0) and defeat the delete.
    expect(res.cookies.get(SESSION_COOKIE)?.maxAge).toBeUndefined();
  });
});
