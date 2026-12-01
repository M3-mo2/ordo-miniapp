import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { withPublicRoute, withRoute } from "@/lib/route-pipeline";
import { MAX_JSON_BYTES } from "@/lib/route-helpers";
import { SESSION_COOKIE } from "@/lib/session";

// `lib/route-pipeline.ts` is the one place the request order is written:
//
//   1. cross-site guard → 403
//   2. session          → 401 bad_session
//   3. [cid] validation  → 404 not_found
//   4. media type        → 415
//   5. body, read through its cap → 413
//
// The routes used to assemble that list by hand, and the copies disagreed:
// `POST .../stop` answered 401/404 where `POST .../messages` answered 403 to the
// same cross-site request. These tests pin the *order* against the pipeline
// itself, so a future reordering fails here once instead of in two routes.

const TOKEN = "payload.signature";

type Init = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

/** A request that arrived on our own origin, with a cookie unless told not to. */
function request(init: Init = {}): NextRequest {
  return new NextRequest("http://localhost/api/x", {
    method: init.method ?? "POST",
    headers: {
      "sec-fetch-site": "same-origin",
      ...init.headers,
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
    },
    body: init.body,
  });
}

/** Next 16 dynamic-route context, or nothing for a non-dynamic route. */
function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

const JSON_HEADERS = { "content-type": "application/json" };

/**
 * A spy handler. The context is typed explicitly because `next typegen` makes
 * the implicit `vi.fn(async () => …)` a zero-argument tuple, and `mock.calls`
 * then has no index [0] — the typecheck that runs in CI sees that, a bare `tsc`
 * does not.
 */
function spyHandler() {
  return vi.fn<
    (ctx: Record<string, unknown>) => Promise<Response>
  >(async () => new Response("ok"));
}

describe("withRoute — the order is the pipeline's", () => {
  it("refuses a cross-site request before it looks at the session", async () => {
    // No cookie AND an attacker origin: the guard answers, so a probe cannot
    // learn from 401-vs-403 whether a session exists.
    const handler = spyHandler();
    const route = withRoute({ cid: true }, handler);

    const res = await route(
      request({ headers: { origin: "https://evil.example" } }),
      context("c_1"),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a cross-site request before it judges the cid", async () => {
    const handler = spyHandler();
    const route = withRoute({ cid: true }, handler);

    const res = await route(
      request({ headers: { origin: "https://evil.example" } }),
      // A malformed id would answer 404 if the path were judged first.
      context("..%2F..%2Fapi%2Fme"),
    );

    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 401 bad_session when the cookie is missing", async () => {
    const handler = spyHandler();
    const route = withRoute({}, handler);

    const res = await route(
      new NextRequest("http://localhost/api/x", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 404 for an inadmissible cid and never calls the handler", async () => {
    const handler = spyHandler();
    const route = withRoute({ cid: true }, handler);

    const res = await route(request(), context("..%2F..%2Fapi%2Fme"));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 415 for a body that is not the declared media type", async () => {
    const handler = spyHandler();
    const route = withRoute({ body: { kind: "json" } }, handler);

    const res = await route(
      request({
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1",
      }),
    );

    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ code: "unsupported_media_type" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a declared length over the cap without reading the body", async () => {
    const handler = spyHandler();
    const route = withRoute({ body: { kind: "json" } }, handler);

    const res = await route(
      request({
        headers: {
          ...JSON_HEADERS,
          "content-length": String(MAX_JSON_BYTES + 1),
        },
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(handler).not.toHaveBeenCalled();
  });

  // The one behaviour delta of the extraction, pinned. The old `proxyJson` ran
  // guard → declared-length 413 → session 401; the pipeline runs guard → 401 →
  // cid → media type → cap. Without this test someone can swap two steps back
  // and every route still answers 2xx for the happy path.
  it("answers 401, not 413, when an anonymous request declares an oversize body", async () => {
    const handler = spyHandler();
    const route = withRoute({}, handler);

    const res = await route(
      new NextRequest("http://localhost/api/x", {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "content-length": String(MAX_JSON_BYTES + 1),
        },
      }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a bodyless route that declares an oversize body, after the session", async () => {
    const handler = spyHandler();
    const route = withRoute({}, handler);

    const res = await route(
      request({
        headers: {
          "content-type": "application/json",
          "content-length": String(MAX_JSON_BYTES + 1),
        },
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("hands an admitted request the session, the encoded cid and the body", async () => {
    const handler = spyHandler();
    const route = withRoute({ cid: true, body: { kind: "json" } }, handler);

    const res = await route(
      request({ headers: JSON_HEADERS, body: JSON.stringify({ text: "hi" }) }),
      context("c_9f2a1b"),
    );

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    const ctx = handler.mock.calls[0][0];
    expect(ctx.session).toBe(TOKEN);
    expect(typeof ctx.cid).toBe("string");
    expect(String(ctx.cid).length).toBeGreaterThan(0);
    expect(ctx.body).toEqual({ text: "hi" });
  });

  it("gives a spec without `cid` a null cid, and never reads a body it did not ask for", async () => {
    const handler = spyHandler();
    const route = withRoute({}, handler);

    await route(request({ headers: JSON_HEADERS, body: '{"ignored":true}' }));

    const ctx = handler.mock.calls[0][0];
    expect(ctx.cid).toBeNull();
    expect(ctx.body).toBeNull();
  });

  it("does not guard GET: it cannot change state", async () => {
    const handler = spyHandler();
    const route = withRoute({}, handler);

    const res = await route(
      request({ method: "GET", headers: { origin: "https://evil.example" } }),
    );

    expect(res.status).toBe(200);
  });
});

describe("withPublicRoute — same order, no session", () => {
  it("still refuses a cross-site request first", async () => {
    const handler = spyHandler();
    const route = withPublicRoute({}, handler);

    const res = await route(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );

    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs the handler without a session and passes the parsed body", async () => {
    const handler = spyHandler();
    const route = withPublicRoute({ body: { kind: "json" } }, handler);

    const res = await route(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin", ...JSON_HEADERS },
        body: JSON.stringify({ initData: "abc" }),
      }),
    );

    expect(res.status).toBe(200);
    const ctx = handler.mock.calls[0][0];
    expect(ctx.body).toEqual({ initData: "abc" });
    expect("session" in ctx).toBe(false);
  });
});
