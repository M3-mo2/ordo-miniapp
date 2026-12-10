import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as sessionPost } from "@/app/api/session/route";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { SESSION_COOKIE } from "@/lib/session";
import { mediaType } from "@/lib/route-helpers";

// S-3(b) — media-type enforcement on the routes that parse a body.
//
// The session cookie is `SameSite=None`, so a third-party page can make the
// browser POST here with the cookie attached. A cross-site `<form>` can send
// only urlencoded, multipart or text/plain — never `application/json` — so
// requiring the JSON media type refuses the form shape at the header, before
// `req.json()` parses it, and keeps a form body off the `bad_request` path that
// clears the cookie. The cross-site guard is the first lock; this is the second.
//
// Pinned here: 415 + no Ordo call + no cookie cleared on `/api/session`, the
// gate passed by JSON with `; charset=utf-8`, a missing header refused rather
// than assumed, the same refusal on `.../messages` and a non-multipart body on
// `.../uploads`, and the guard winning over the gate on a cross-site form.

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

function post(
  path: string,
  options: {
    headers?: Record<string, string>;
    body?: string;
    withSession?: boolean;
  } = {},
): NextRequest {
  const { headers = {}, body, withSession = true } = options;
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      ...(withSession
        ? { cookie: `${SESSION_COOKIE}=${TOKEN}`, "sec-fetch-site": "same-origin" }
        : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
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

describe("mediaType", () => {
  it("lower-cases, drops parameters, and treats a missing/empty header as null", () => {
    const typed = (headers: Record<string, string>): string | null =>
      mediaType(post("/api/session", { headers }));
    expect(typed({ "content-type": "Application/JSON; charset=UTF-8" })).toBe("application/json");
    expect(typed({})).toBeNull();
    expect(typed({ "content-type": "  " })).toBeNull();
  });
});

describe("POST /api/session — media type", () => {
  it("415s a urlencoded form, never calls Ordo and keeps the session cookie", async () => {
    const res = await sessionPost(
      post("/api/session", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "initData=stolen",
      }),
    );

    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ code: "unsupported_media_type" });
    expect(fetchMock).not.toHaveBeenCalled();
    // A refusal must not be a forced logout: only the `bad_request` path below
    // this gate clears the cookie.
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("415s a text/plain body and a missing Content-Type", async () => {
    const shapes: Record<string, string>[] = [
      { "content-type": "text/plain" },
      {},
    ];
    for (const headers of shapes) {
      fetchMock.mockClear();
      const res = await sessionPost(
        post("/api/session", { headers, body: JSON.stringify({ initData: "x" }) }),
      );
      expect(res.status).toBe(415);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("lets JSON with a charset parameter through", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ token: TOKEN, user: { id: "u1" } }));

    const res = await sessionPost(
      post("/api/session", {
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ initData: "query_id=1&hash=abc" }),
        withSession: false,
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("403s a cross-site form before the media-type check (guard order)", async () => {
    const res = await sessionPost(
      post("/api/session", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "cross-site",
          origin: "https://evil.example",
        },
        body: "initData=stolen",
        withSession: false,
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/conversations/[cid]/messages — media type", () => {
  it("415s a text body, then still forwards a JSON one", async () => {
    const refused = await messagesPost(
      post("/api/conversations/c1/messages", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ text: "hi" }),
      }),
      context("c1"),
    );
    expect(refused.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      new Response("data: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const forwarded = await messagesPost(
      post("/api/conversations/c1/messages", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      }),
      context("c1"),
    );
    expect(forwarded.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await forwarded.body?.cancel();
  });

  it("404s a malformed cid before it ever looks at the media type", async () => {
    // The 404 is about the path, not the body. Checking the body first would
    // answer `unsupported_media_type` for a route that was never reached, and
    // send the client off to fix a Content-Type that was not the problem.
    const res = await messagesPost(
      post("/api/conversations/..%2fadmin/messages", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ text: "hi" }),
      }),
      context("../admin"),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/conversations/[cid]/uploads — media type", () => {
  it("415s a JSON body and never calls Ordo (multipart covered by the upload tests)", async () => {
    const res = await uploadsPost(
      post("/api/conversations/c1/uploads", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: "notes.txt" }),
      }),
      context("c1"),
    );

    expect(res.status).toBe(415);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
