import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { POST as sessionPost } from "@/app/api/session/route";
import { SESSION_COOKIE } from "@/lib/session";
import {
  MAX_INIT_DATA_CHARS,
  MAX_JSON_BYTES,
  MAX_UPLOAD_BYTES,
} from "@/lib/route-helpers";

// S-4 — the request body caps, at the route level.
//
// Route Handlers buffer the whole body in memory, so the cap has to be applied
// before the body is touched. Two attacks are pinned here: a declared-oversize
// `Content-Length` (refused from the header alone) and a request that simply
// sends an oversize body without declaring it (refused after parsing, before
// Ordo is called).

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

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

/** A POST whose `Content-Length` claims `length` bytes but whose body is empty. */
function declaringLength(path: string, length: number): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "content-length": String(length),
    },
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

describe("upload body cap", () => {
  it("413s on a declared oversize Content-Length without touching the body", async () => {
    const res = await uploadsPost(
      declaringLength("/api/conversations/c1/uploads", MAX_UPLOAD_BYTES + 1024 * 1024),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an oversize file that arrives without a declared length", async () => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin"));

    const res = await uploadsPost(
      new NextRequest("http://localhost/api/conversations/c1/uploads", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${TOKEN}` },
        body: form,
      }),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("JSON body cap", () => {
  it("413s an oversize turn body", async () => {
    const res = await messagesPost(
      declaringLength("/api/conversations/c1/messages", MAX_JSON_BYTES + 1),
      context("c1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("413s an oversize /api/session body and keeps the existing session", async () => {
    const res = await sessionPost(
      declaringLength("/api/session", MAX_JSON_BYTES + 1),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "bad_request" });
    // A cap rejection is not a failed sign-in: do not clear the cookie.
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400s an absurdly long initData inside a small body", async () => {
    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: "a".repeat(MAX_INIT_DATA_CHARS + 1) }),
      }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still exchanges a normal session (regression guard for the cap)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ token: TOKEN, user: { id: 7 } }),
    );

    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ initData: "query_id=AAE&hash=abc" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user: { id: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
