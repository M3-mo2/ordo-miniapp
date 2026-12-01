import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { POST as gateCheckPost } from "@/app/api/gate/check/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-3 completion: app/api/__tests__/csrf.test.ts pins the guard on
// POST /api/conversations, .../stop and /api/session. The three mutating routes
// it does not touch are the expensive ones — the SSE pipe-through, the 20 MB
// upload, and the gate re-check — so a guard dropped from one of them would
// stay green. Same invariants: 403 `forbidden`, Ordo never called, and the
// session cookie is NOT cleared (a forced logout is the attack).
//
// POST /api/gate/check takes no body: a cross-site `<form method="post">` is
// enough, which is exactly why it is in scope.
//
// File from QA (9/9 on 53b7afd), carried to edbedf5 where the 415 media-type
// gate runs after the guard on /messages and /uploads and gate/check is a
// proxyJson route. One change from QA's copy: the upstream mock answers JSON
// rather than SSE for every route, and the same-origin control asserts 200
// instead of "not 403". With an SSE body, the two JSON routes 502'd on parse,
// so that control only proved the request was not refused — it would stay green
// if the handler were broken in any other way. Here the control proves the
// same-origin request actually reaches Ordo and succeeds.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";
const BOUNDARY = "----ordoCsrfBoundary";

type RouteCase = {
  name: string;
  path: string;
  handler: (req: NextRequest) => Promise<Response>;
  body: () => { body: BodyInit | undefined; contentType: string };
};

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

const CASES: RouteCase[] = [
  {
    name: "POST /api/conversations/[cid]/messages",
    path: "/api/conversations/c1/messages",
    handler: (req) => messagesPost(req, context("c1")),
    body: () => ({
      body: JSON.stringify({ text: "hi" }),
      contentType: "application/json",
    }),
  },
  {
    name: "POST /api/conversations/[cid]/uploads",
    path: "/api/conversations/c1/uploads",
    handler: (req) => uploadsPost(req, context("c1")),
    body: () => ({
      body:
        `--${BOUNDARY}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="notes.txt"\r\n' +
        "Content-Type: text/plain\r\n\r\nhello\r\n" +
        `--${BOUNDARY}--\r\n`,
      contentType: `multipart/form-data; boundary=${BOUNDARY}`,
    }),
  },
  {
    name: "POST /api/gate/check",
    path: "/api/gate/check",
    handler: (req) => gateCheckPost(req),
    body: () => ({ body: undefined, contentType: "application/x-www-form-urlencoded" }),
  },
];

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function request(c: RouteCase, headers: Record<string, string>): NextRequest {
  const { body, contentType } = c.body();
  return new NextRequest(`http://localhost${c.path}`, {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "content-type": contentType,
      ...headers,
    },
    body,
  });
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("cross-site guard on the pipe-through routes", () => {
  for (const c of CASES) {
    it(`${c.name}: cross-site POST -> 403, no Ordo, no logout`, async () => {
      const res = await c.handler(
        request(c, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }),
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: "forbidden" });
      expect(fetchMock, "a refused request must not reach Ordo").not.toHaveBeenCalled();
      expect(res.headers.get("set-cookie"), "a refusal must not clear the session").toBeNull();
    });

    it(`${c.name}: foreign Origin alone -> 403`, async () => {
      const res = await c.handler(request(c, { origin: "https://evil.example" }));

      expect(res.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${c.name}: same-origin POST reaches Ordo and succeeds`, async () => {
      const res = await c.handler(
        request(c, { "sec-fetch-site": "same-origin", origin: "http://localhost" }),
      );

      expect(res.status, "the guard must not refuse our own origin").toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }
});
