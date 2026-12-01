import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as meGet } from "@/app/api/me/route";
import { GET as gateGet } from "@/app/api/gate/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-10 — routes answer with the bounded §3 envelope, not Ordo's body verbatim.
//
// Ordo is our dependency, not our user's: a field it adds (or echoes back from a
// relayed request) must not reach the browser because the proxy was lazy.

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

function request(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "GET",
    headers: { cookie: `${SESSION_COOKIE}=${TOKEN}` },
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

describe("bounded error envelope", () => {
  it("does not forward extra fields on a plain error code", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { code: "no_balance", detail: "ledger ref 4471", api_key: "sk-live-nope" },
        403,
      ),
    );

    const res = await meGet(request("/api/me"));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "no_balance" });
  });

  it("keeps only the documented channels on not_subscribed", async () => {
    const channels = [
      { target: "@news", title: "News", url: "https://t.me/news" },
      { target: "@x", title: "X", url: "javascript:alert(1)" },
    ];
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "not_subscribed", channels, internal: { id: 7 } }, 403),
    );

    const res = await gateGet(request("/api/gate"));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      code: "not_subscribed",
      channels: [{ target: "@news", title: "News", url: "https://t.me/news" }],
    });
  });
});
