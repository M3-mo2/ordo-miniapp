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

  it("sets an httpOnly, lax, path-scoped cookie with the 7-day maxAge", () => {
    const res = NextResponse.json({});
    setSessionCookie(res, "signed.token");

    const cookie = res.cookies.get(SESSION_COOKIE);
    expect(cookie?.value).toBe("signed.token");
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("lax");
    expect(cookie?.path).toBe("/");
    expect(cookie?.maxAge).toBe(7 * 24 * 3600);
    // NODE_ENV is "test" here, so the cookie must not be Secure.
    expect(cookie?.secure).toBe(false);

    const header = res.headers.get("set-cookie") ?? "";
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=lax");
    expect(header).toContain("Max-Age=604800");
  });

  it("marks the cookie Secure in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    const res = NextResponse.json({});
    setSessionCookie(res, "signed.token");
    expect(res.cookies.get(SESSION_COOKIE)?.secure).toBe(true);
  });
});

describe("clearSessionCookie", () => {
  it("expires the cookie", () => {
    const res = NextResponse.json({});
    setSessionCookie(res, "signed.token");
    clearSessionCookie(res);
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBe("");
  });
});
