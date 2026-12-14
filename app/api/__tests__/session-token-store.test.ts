import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as sessionPost } from "@/app/api/session/route";
import { resetRequestLimits } from "@/lib/request-limits";

// Review F3, write half: `POST /api/session` used to store whatever token Ordo
// returned, without the shape check every other route applies to the cookie. A
// token the app would reject was therefore stored and then answered
// `401 invalid_session` on every request, while a re-exchange minted the same
// value again — a loop with no exit.
//
// The read half (the grammar itself) is `lib/__tests__/session-token.test.ts`.
// Here the question is only what the route does with a minted token.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let errorLog: ReturnType<typeof vi.spyOn>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function exchange(): NextRequest {
  return new NextRequest("http://localhost/api/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      origin: "http://localhost",
    },
    body: JSON.stringify({ initData: "good" }),
  });
}

/** The Set-Cookie value for the session, or `null`. */
function sessionCookie(res: Response): string | null {
  return res.headers.get("set-cookie");
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  resetRequestLimits();
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorLog.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("POST /api/session — refuses to store a token the app would reject", () => {
  it("answers 502 and sets no cookie for a token without a signature segment", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ user: { id: 1 }, token: "not-a-token" }),
    );

    const res = await sessionPost(exchange());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
    // The decisive part: the browser is not handed a cookie that every later
    // request would answer `401 invalid_session` to.
    expect(sessionCookie(res)).toBeNull();
    expect(errorLog).toHaveBeenCalled();
  });

  it("answers 502 for a token carrying a byte a cookie cannot transport", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ user: { id: 1 }, token: "T1.1700000000.ab cd" }),
    );

    const res = await sessionPost(exchange());

    expect(res.status).toBe(502);
    expect(sessionCookie(res)).toBeNull();
  });

  it("stores the documented mint, including base64 padding", async () => {
    // The grammar the reviewed build refused: `=` padding (and it accepts a
    // fourth segment). If the read path accepts a shape the write path refuses,
    // a format change is a lockout; both sides use one validator.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ user: { id: 1 }, token: "T1.1700000000.abc+/def==" }),
    );

    const res = await sessionPost(exchange());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: 1 } });
    expect(sessionCookie(res)).toContain("ordo_session=");
  });
});
