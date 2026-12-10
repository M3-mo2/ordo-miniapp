import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { POST } from "@/app/api/session/route";
import { SESSION_COOKIE, SESSION_USER_COOKIE } from "@/lib/session";

// The route is exercised directly by importing the exported `POST` and calling
// it with a `NextRequest` — no dev server. `global.fetch` is stubbed so the
// Ordo side is fully controlled and no network is touched. Every test also
// pins what the route must *not* leak: the session token never appears in the
// JSON body, and an unexpected failure never carries Ordo's payload.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";

const USER = { id: 1001, first_name: "Test", username: "tester", language: "en" };
const OTHER_USER = { id: 2002, first_name: "Other", username: "other", language: "en" };

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A session-exchange request with the given JSON body (already serialized). */
function sessionRequest(body: string): NextRequest {
  return new NextRequest("http://localhost/api/session", {
    method: "POST",
    body,
    headers: { "content-type": "application/json" },
  });
}

function successRequest(initData = "raw-init-data"): NextRequest {
  return sessionRequest(JSON.stringify({ initData }));
}

/** A valid-looking Telegram `initData` carrying the given user id. */
function initDataFor(userId: number): string {
  return new URLSearchParams({
    auth_date: "1",
    user: JSON.stringify({ id: userId, first_name: "Test" }),
    hash: "abc",
  }).toString();
}

/** A session-exchange request that also carries an existing session cookie. */
function cookieRequest(
  body: string,
  cookies = `${SESSION_COOKIE}=old.token`,
): NextRequest {
  return new NextRequest("http://localhost/api/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      cookie: cookies,
    },
    body,
  });
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("POST /api/session", () => {
  it("sets an httpOnly cookie and returns only the user", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: "payload.signature", user: USER }));

    const res = await POST(successRequest());

    expect(res.status).toBe(200);
    // The token is minted into the cookie and nowhere else.
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=none");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`${SESSION_COOKIE}=payload.signature`);

    // Per-session answer: never cached, on any status (see 4e9b649 and this
    // route's own `errorResponse` comment).
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ user: USER });
    expect(body).not.toHaveProperty("token");
    expect(JSON.stringify(body)).not.toContain("payload.signature");
  });

  it("forwards initData to Ordo with the service key and no bearer", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: "t", user: USER }));

    await POST(successRequest("signed-init-data"));

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_URL}/api/session`);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-api-key")).toBe(API_KEY);
    expect(headers.get("authorization")).toBeNull();
    expect(init?.body).toBe(JSON.stringify({ initData: "signed-init-data" }));
  });

  it("propagates bad_initdata with its status", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_initdata" }, 401));

    const res = await POST(successRequest());

    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ code: "bad_initdata" });
  });

  it("clears the cookie when Ordo rejects the session", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "banned" }, 403));

    // The export is typed `Response` (the pipeline serves every route); the
    // cookie assertions below need the `NextResponse` it actually is.
    const res = (await POST(successRequest())) as NextResponse;

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "banned" });
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBe("");
    expect(res.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=`);
  });

  it("clears an expired cookie when the re-exchange is rejected", async () => {
    // The browser still holds a dead cookie when the client re-exchanges on a
    // `bad_session`. If that exchange is refused, the stale token must not
    // survive: the deletion mirrors the set flags (lib/session.ts).
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_session" }, 401));
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_initdata" }, 401));

    const res = (await POST(
      cookieRequest(
        JSON.stringify({ initData: "stale-init-data" }),
        `${SESSION_COOKIE}=expired.signature`,
      ),
    )) as NextResponse;

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_initdata" });
    expect(res.cookies.get(SESSION_COOKIE)?.value).toBe("");
    expect(res.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refreshes the cookie for the same user without a prompt", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ user: USER }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: "refreshed.signature", user: USER }),
    );

    const res = await POST(
      cookieRequest(JSON.stringify({ initData: initDataFor(USER.id) })),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(
      `${SESSION_COOKIE}=refreshed.signature`,
    );
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([`${ORDO_URL}/api/me`, `${ORDO_URL}/api/session`]);
    const meHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(meHeaders.get("authorization")).toBe("Bearer old.token");
  });

  it("learns the existing user from the recorded owner when /api/me has no profile", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ balance_cents: 250, balance_usd: 2.5 }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: "refreshed.signature", user: USER }),
    );

    const res = await POST(
      cookieRequest(
        JSON.stringify({ initData: initDataFor(USER.id) }),
        `${SESSION_COOKIE}=old.token; ${SESSION_USER_COOKIE}=${USER.id}`,
      ),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(
      `${SESSION_COOKIE}=refreshed.signature`,
    );
  });

  it("answers 409 switch_required for a different user and leaves the cookie alone", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ user: USER }));

    const res = await POST(
      cookieRequest(JSON.stringify({ initData: initDataFor(OTHER_USER.id) })),
    );

    expect(res.status).toBe(409);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ code: "switch_required" });
    // Only the identity check ran; Ordo's session endpoint was not touched.
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([`${ORDO_URL}/api/me`]);
  });

  it("replaces the session for a different user when confirmSwitch is true", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ user: USER }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: "switched.signature", user: OTHER_USER }),
    );

    const res = await POST(
      cookieRequest(
        JSON.stringify({
          initData: initDataFor(OTHER_USER.id),
          confirmSwitch: true,
        }),
      ),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(
      `${SESSION_COOKIE}=switched.signature`,
    );
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([`${ORDO_URL}/api/me`, `${ORDO_URL}/api/session`]);
  });

  it("behaves as today when /api/me rejects the existing session", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_session" }, 401));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: "fresh.signature", user: OTHER_USER }),
    );

    const res = await POST(
      cookieRequest(JSON.stringify({ initData: initDataFor(OTHER_USER.id) })),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain(
      `${SESSION_COOKIE}=fresh.signature`,
    );
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([`${ORDO_URL}/api/me`, `${ORDO_URL}/api/session`]);
  });

  it("rejects a malformed body with 400 bad_request and never calls Ordo", async () => {
    for (const body of ["{}", JSON.stringify({ initData: 123 }), JSON.stringify({ initData: "" }), "not json"]) {
      const res = await POST(sessionRequest(body));
      expect(res.status, `body: ${body}`).toBe(400);
      expect(res.headers.get("cache-control"), `body: ${body}`).toBe("no-store");
      expect(await res.json()).toEqual({ code: "bad_request" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a network failure to 502 error without leaking internals", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8080"));

    const res = await POST(successRequest());

    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ code: "error" });
  });

  it("maps an unexpected Ordo failure to 502 error without its payload", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "error", detail: "traceback ..." }, 500));

    const res = await POST(successRequest());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
  });

  it("maps a misconfigured service key to 502 error", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_api_key" }, 401));

    const res = await POST(successRequest());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
  });
});
