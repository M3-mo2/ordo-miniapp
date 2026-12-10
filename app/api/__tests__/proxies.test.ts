import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as meGet } from "@/app/api/me/route";
import { GET as gateGet } from "@/app/api/gate/route";
import { POST as gateCheckPost } from "@/app/api/gate/check/route";
import {
  GET as conversationsGet,
  POST as conversationsPost,
} from "@/app/api/conversations/route";
import { GET as conversationGet } from "@/app/api/conversations/[cid]/route";
import { POST as stopPost } from "@/app/api/conversations/[cid]/stop/route";
import { GET as healthGet } from "@/app/api/health/route";
import { SESSION_COOKIE } from "@/lib/session";

// Task 5: the seven route handlers are thin authenticated proxies to Ordo
// (docs/miniapp-api.md §4). Each exported handler is imported and called
// directly with a constructed `NextRequest` (and, for `[cid]` routes, a
// `{ params: Promise.resolve({ cid }) }` context — Next 16's dynamic-params
// shape). `global.fetch` is stubbed so no network is touched and every Ordo
// path/method/header can be asserted exactly.
//
// The two invariants that matter most:
//   - a missing cookie is a 401 `bad_session` **without** any Ordo call, and
//   - every other outcome is Ordo's, unchanged (status + JSON body).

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

/** A request to the Mini App route, with the session cookie unless told not to. */
function request(
  path: string,
  options: { method?: string; withSession?: boolean } = {},
): NextRequest {
  const { method = "GET", withSession = true } = options;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: withSession ? { cookie: `${SESSION_COOKIE}=${TOKEN}`, "sec-fetch-site": "same-origin" } : {},
  });
}

/** Next 16 dynamic route context: `params` is a Promise of the route params. */
function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

/** The `[name, invoke]` pairs for the six authenticated routes. */
const AUTHENTICATED_ROUTES: Array<[string, () => Promise<Response>]> = [
  ["GET /api/me", () => meGet(request("/api/me", { withSession: false }))],
  ["GET /api/gate", () => gateGet(request("/api/gate", { withSession: false }))],
  ["POST /api/gate/check", () => gateCheckPost(request("/api/gate/check", { method: "POST", withSession: false }))],
  ["GET /api/conversations", () => conversationsGet(request("/api/conversations", { withSession: false }))],
  ["POST /api/conversations", () => conversationsPost(request("/api/conversations", { method: "POST", withSession: false }))],
  ["GET /api/conversations/[cid]", () => conversationGet(request("/api/conversations/c1", { withSession: false }), context("c1"))],
  ["POST /api/conversations/[cid]/stop", () => stopPost(request("/api/conversations/c1/stop", { method: "POST", withSession: false }), context("c1"))],
];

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

describe("authenticated proxy routes", () => {
  it("401s without a session and does not call fetch", async () => {
    for (const [name, invoke] of AUTHENTICATED_ROUTES) {
      const res = await invoke();
      expect(res.status, name).toBe(401);
      expect(await res.json(), name).toEqual({ code: "bad_session" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the session token to Ordo", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ balance_cents: 250, balance_usd: 2.5 }));

    const res = await meGet(request("/api/me"));

    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_URL}/api/me`);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("x-api-key")).toBe(API_KEY);
  });

  it("passes through a 403 no_balance unchanged", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "no_balance" }, 403));

    const res = await meGet(request("/api/me"));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "no_balance" });
  });

  it("passes through 401 bad_session for an expired cookie", async () => {
    // An expired cookie is still *present*, so the pipeline forwards it to
    // Ordo (only a missing cookie is refused locally). Ordo's verdict is the
    // documented envelope; the client then performs its one re-exchange.
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "bad_session" }, 401));

    const res = await meGet(request("/api/me"));

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
  });

  it("passes through a 403 not_subscribed with channels", async () => {
    const channels = [
      { target: "-1001234567890", title: "Ordo Group", url: "https://t.me/c/1234567890" },
    ];
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "not_subscribed", channels }, 403));

    const res = await gateGet(request("/api/gate"));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "not_subscribed", channels });
  });

  it("passes through a 404 not_found for a conversation detail", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "not_found" }, 404));

    const res = await conversationGet(request("/api/conversations/stale"), context("stale"));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
  });

  it("maps a network failure to 502 error without leaking internals", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8080"));

    const res = await meGet(request("/api/me"));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
  });

  it("uses the correct Ordo path and method per route", async () => {
    const cases: Array<[string, () => Promise<Response>, string, string, number]> = [
      ["me", () => meGet(request("/api/me")), `${ORDO_URL}/api/me`, "GET", 200],
      ["gate", () => gateGet(request("/api/gate")), `${ORDO_URL}/api/gate`, "GET", 200],
      ["gate/check", () => gateCheckPost(request("/api/gate/check", { method: "POST" })), `${ORDO_URL}/api/gate/check`, "POST", 200],
      ["list", () => conversationsGet(request("/api/conversations")), `${ORDO_URL}/api/conversations`, "GET", 200],
      ["create", () => conversationsPost(request("/api/conversations", { method: "POST" })), `${ORDO_URL}/api/conversations`, "POST", 201],
      ["detail", () => conversationGet(request("/api/conversations/c_9f2a1b"), context("c_9f2a1b")), `${ORDO_URL}/api/conversations/c_9f2a1b`, "GET", 200],
      ["stop", () => stopPost(request("/api/conversations/c_9f2a1b/stop", { method: "POST" }), context("c_9f2a1b")), `${ORDO_URL}/api/conversations/c_9f2a1b/stop`, "POST", 200],
    ];

    for (const [name, invoke, expectedUrl, expectedMethod, successStatus] of cases) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }, successStatus));
      const res = await invoke();
      const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
      expect(String(url), name).toBe(expectedUrl);
      expect(init?.method, name).toBe(expectedMethod);
      expect(res.status, name).toBe(successStatus);
    }
  });

  it("forwards cid to Ordo", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ stopped: true }));

    await stopPost(request("/api/conversations/opaque-id-42/stop", { method: "POST" }), context("opaque-id-42"));

    const [url] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_URL}/api/conversations/opaque-id-42/stop`);
  });
});

describe("GET /api/health", () => {
  it("health returns ok without auth", async () => {
    const res = await healthGet();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
