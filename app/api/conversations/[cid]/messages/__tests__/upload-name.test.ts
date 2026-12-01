import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { SESSION_COOKIE } from "@/lib/session";

// S-7 — the route refuses an unsafe `upload` name before it reaches Ordo.
//
// The name comes from the browser's file picker. Forwarding `../../x` with our
// service key attached would make the Mini App the delivery mechanism for a
// traversal that the browser's own file handling would never allow.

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

function request(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c1/messages", {
    method: "POST",
    headers: {
      cookie: `${SESSION_COOKIE}=${TOKEN}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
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

describe("upload name guard", () => {
  it.each(["../x", "a\\b", "a\0b", "a".repeat(300)])(
    "400s bad_upload for %j and never calls Ordo",
    async (upload) => {
      const res = await messagesPost(request({ text: "hi", upload }), context("c1"));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "bad_upload" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("forwards a plain filename unchanged", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("event: delta\ndata: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const res = await messagesPost(
      request({ text: "hi", upload: "notes.txt" }),
      context("c1"),
    );

    expect(res.status).toBe(200);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.body).toBe(JSON.stringify({ text: "hi", upload: "notes.txt" }));
  });
});
