import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as conversationGet } from "@/app/api/conversations/[cid]/route";
import { POST as stopPost } from "@/app/api/conversations/[cid]/stop/route";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { encodeCid } from "@/lib/cid";
import { SESSION_COOKIE } from "@/lib/session";

// The [cid] routes interpolate a URL segment into the outbound Ordo path, so an
// unvalidated id can rewrite it (lib/cid.ts documents the reproduced cases).
// These tests are the route-level half of that guard: a value that fails
// `encodeCid` answers the documented `404 not_found` **without** touching Ordo,
// and it does so *after* the session check, so an unauthenticated caller still
// gets §3's `401 bad_session` and can run its one recovery attempt.

const ORDO_API_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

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

function context(cid: string): { params: Promise<{ cid: string }> } {
  return { params: Promise.resolve({ cid }) };
}

/** Invoke one of the four `[cid]` routes exactly as Next would. */
type Invoke = (cid: string, withSession?: boolean) => Promise<Response>;

const ROUTES: Array<[string, Invoke]> = [
  [
    "GET /api/conversations/[cid]",
    (cid, withSession = true) =>
      conversationGet(
        request(`/api/conversations/${cid}`, { withSession }),
        context(cid),
      ),
  ],
  [
    "POST /stop",
    (cid, withSession = true) =>
      stopPost(
        request(`/api/conversations/${cid}/stop`, { method: "POST", withSession }),
        context(cid),
      ),
  ],
  [
    "POST /messages",
    (cid, withSession = true) =>
      messagesPost(
        request(`/api/conversations/${cid}/messages`, {
          method: "POST",
          withSession,
        }),
        context(cid),
      ),
  ],
  [
    "POST /uploads",
    (cid, withSession = true) =>
      uploadsPost(
        request(`/api/conversations/${cid}/uploads`, {
          method: "POST",
          withSession,
        }),
        context(cid),
      ),
  ],
];

beforeEach(() => {
  process.env.ORDO_API_URL = ORDO_API_URL;
  process.env.ORDO_API_KEY = API_KEY;
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.ORDO_API_URL;
  delete process.env.ORDO_API_KEY;
});

describe("[cid] routes: traversal and injection are rejected before Ordo", () => {
  const HOSTILE = [
    "../api/me",
    "..%2F..%2Fapi%2Fme",
    "abc?admin=1",
    "abc/def",
    "..",
    "",
  ];

  for (const [name, invoke] of ROUTES) {
    it(`${name} answers 404 not_found for a malformed id`, async () => {
      for (const cid of HOSTILE) {
        const res = await invoke(cid);
        expect(res.status, cid).toBe(404);
        expect(await res.json(), cid).toEqual({ code: "not_found" });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${name} answers 401 bad_session before looking at the id`, async () => {
      // §3 makes `bad_session` the only code the client recovers from;
      // answering 404 first would strand an expired session on a dead end.
      const res = await invoke("..", false);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ code: "bad_session" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it("still forwards ordinary and dotted ids unchanged", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await conversationGet(
      request("/api/conversations/chat_2026.10.23"),
      context("chat_2026.10.23"),
    );

    expect(res.status).toBe(200);
    const [url] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(`${ORDO_API_URL}/api/conversations/chat_2026.10.23`);
  });

  it("rejects the fully decoded traversal form production actually delivers", async () => {
    // Next decodes the dynamic segment before the handler runs, so the handler
    // receives `../../api/me`; assert that decoded form, not the raw escape.
    const cid = decodeURIComponent("..%2F..%2Fapi%2Fme");
    expect(cid).toBe("../../api/me");
    expect(encodeCid(cid)).toBeNull();

    const res = await conversationGet(
      request("/api/conversations/x"),
      context(cid),
    );
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
