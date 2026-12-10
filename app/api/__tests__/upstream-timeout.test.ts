import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as meGet } from "@/app/api/me/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-3 — a non-streaming proxy had no deadline. Against an Ordo stub that never
// answers, `/api/me` stayed pending indefinitely. It must now answer the
// documented generic envelope with 504, and a healthy call must still work.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function request(): NextRequest {
  return new NextRequest("http://localhost/api/me", {
    method: "GET",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
    },
  });
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  vi.stubEnv("ORDO_JSON_TIMEOUT_MS", "50");
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("non-streaming upstream deadline", () => {
  it("answers 504 error when Ordo never responds", async () => {
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );

    const res = await meGet(request());

    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ code: "error" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("still returns a normal response when Ordo answers", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ balance_cents: 250, balance_usd: 2.5 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await meGet(request());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ balance_cents: 250, balance_usd: 2.5 });
  });
});
