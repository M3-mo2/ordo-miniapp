import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as conversationsPost } from "@/app/api/conversations/route";
import { POST as stopPost } from "@/app/api/conversations/[cid]/stop/route";
import { GET as meGet } from "@/app/api/me/route";
import { POST as sessionPost } from "@/app/api/session/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-3 — the cross-site request guard (lib/route-helpers.ts `rejectCrossSite`).
//
// The cookie is `SameSite=None` because Telegram renders the Mini App in a
// cross-site iframe, so a third-party page can make the browser POST to these
// routes with the cookie attached. The guard refuses a request that the browser
// itself marks `Sec-Fetch-Site: cross-site`, and one whose `Origin` is not this
// app's host. The invariants pinned here:
//   - cross-site → 403 `forbidden`, and Ordo is never called,
//   - same-origin → unchanged behaviour; header-less *with* the cookie → 403,
//   - `GET` is not guarded, because it does not change state.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A request to a Mini App route with the session cookie and the given headers. */
function request(
  path: string,
  headers: Record<string, string>,
  options: { method?: string } = {},
): NextRequest {
  const { method = "POST" } = options;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { cookie: `${SESSION_COOKIE}=${TOKEN}`, ...headers },
  });
}

/** Next 16 dynamic route context: `params` is a Promise of the route params. */
function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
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

describe("cross-site request guard", () => {
  it("403s a cross-site POST and never calls Ordo", async () => {
    const res = await conversationsPost(
      request("/api/conversations", { "sec-fetch-site": "cross-site" }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s a cross-site POST to a bodyless [cid] route (a plain form is enough)", async () => {
    const res = await stopPost(
      request("/api/conversations/c1/stop", {
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example",
      }),
      context("c1"),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s a cross-site /stop with no session: the guard runs before the 401", async () => {
    const res = await stopPost(
      new NextRequest("http://localhost/api/conversations/c1/stop", {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
        },
      }),
      context("c1"),
    );

    // Without the guard first this is a 401, which tells the caller a session
    // is absent — the one thing a cross-site probe must not learn.
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s a foreign Origin even without Sec-Fetch-Site", async () => {
    const res = await conversationsPost(
      request("/api/conversations", { origin: "https://evil.example" }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s an opaque Origin (`Origin: null`, a sandboxed iframe)", async () => {
    const res = await conversationsPost(
      request("/api/conversations", { origin: "null" }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows a same-origin POST through unchanged", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "c9" }, 201));

    const res = await conversationsPost(
      request("/api/conversations", {
        origin: "http://localhost",
        "sec-fetch-site": "same-origin",
      }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "c9" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("403s a POST with neither header when it carries the session cookie", async () => {
    // Fail closed: the ambient credential is attached and the request says
    // nothing about where it came from, so there is nothing to verify against.
    const res = await conversationsPost(request("/api/conversations", {}));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s `same-site`: a sibling subdomain is not us", async () => {
    const res = await conversationsPost(
      request("/api/conversations", { "sec-fetch-site": "same-site" }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s an unrecognised Sec-Fetch-Site value (fail closed, not fail open)", async () => {
    const res = await conversationsPost(
      request("/api/conversations", { "sec-fetch-site": "same-originish" }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403s a same-origin Sec-Fetch-Site that comes with a foreign Origin", async () => {
    // A browser cannot produce this pair; a non-browser client can. When the two
    // headers disagree, the stricter one decides.
    const res = await conversationsPost(
      request("/api/conversations", {
        "sec-fetch-site": "same-origin",
        origin: "https://evil.example",
      }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets a cookie-less first login through: the legacy webview sends neither header", async () => {
    // /api/session mints credentials from a body, so a forged call there is
    // login CSRF — but a cookie-less call has no credential to forge *with*, and
    // refusing it would turn this guard into a launch failure for the iOS <=15
    // webview's very first login. A browser-originated attack on this route
    // always carries `Origin`, which the test above pins as refusable.
    fetchMock.mockResolvedValueOnce(jsonResponse({ user: { id: "u1" }, token: TOKEN }));

    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: "query_id=1&hash=abc" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("allows the origin pinned by APP_ORIGIN (tunnel rewrites Host)", async () => {
    vi.stubEnv("APP_ORIGIN", "https://mini.example.com");
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "c9" }, 201));

    const res = await conversationsPost(
      request("/api/conversations", {
        origin: "https://mini.example.com",
        "sec-fetch-site": "same-origin",
      }),
    );

    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pins APP_ORIGIN exactly: a host that matches but the scheme does not is refused", async () => {
    vi.stubEnv("APP_ORIGIN", "https://mini.example.com");
    // A pinned origin is compared whole (scheme + host + port), so an http://
    // hop on the pinned host is not the origin we named.
    const res = await conversationsPost(
      request("/api/conversations", {
        origin: "http://mini.example.com",
        "sec-fetch-site": "same-origin",
      }),
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not guard GET: a cross-site GET still answers normally", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ user: { id: 1 } }));

    const res = await meGet(
      request(
        "/api/me",
        { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        { method: "GET" },
      ),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("403s a cross-site POST /api/session without clearing the cookie", async () => {
    const res = await sessionPost(
      request("/api/session", {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    // The error path of the exchange clears the cookie; a refused request must
    // not, or cross-site would be a one-request forced logout.
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
