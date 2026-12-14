import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as sessionPost } from "@/app/api/session/route";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { SESSION_COOKIE } from "@/lib/session";
import { resetProxySlots } from "@/lib/route-helpers";

// Review F1 and F2, asserted through the routes and their status codes.
//
// F1: the throttle identity must not depend on a header the deployment never
// receives, and a header the client can set must never create or drain a
// bucket. With `TRUSTED_CLIENT_IP_HEADER` unset (this deployment) turns key on
// the session token's hash; with it set, the named header is the address keys,
// and an app-wide ceiling bounds the total.
//
// F2: an upload body that never finishes is cut at a deadline, and the slot it
// held is released — a few half-open sockets cannot deny uploads to everyone.
//
// Every test uses its own session token (and, where the ceiling is the subject,
// its own ceiling) so the file needs no test-only reset hook: it runs against
// the reviewed build too, and fails there on the behaviour, not on an import.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let errorLog: ReturnType<typeof vi.spyOn>;

/** A distinct, well-formed session token per test/scenario. */
function token(tag: string): string {
  return `T1.1797857923.${tag}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function context(cid: string): { params: Promise<Record<string, string>> } {
  return { params: Promise.resolve({ cid }) };
}

/** A turn POST as the Mini App sends it: JSON, same-origin, with a cookie. */
function turnRequest(cookie: string, header?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c_1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      origin: "http://localhost",
      cookie: `${SESSION_COOKIE}=${cookie}`,
      ...header,
    },
    body: JSON.stringify({ text: "hi" }),
  });
}

/** The anonymous exchange; `header` is whatever the caller claims to be. */
function sessionRequest(header?: Record<string, string>): NextRequest {
  return new NextRequest("http://localhost/api/session", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      origin: "http://localhost",
      ...header,
    },
    body: JSON.stringify({ initData: "good" }),
  });
}

const BOUNDARY = "----limitsBoundary";

type NextRequestInit = NonNullable<ConstructorParameters<typeof NextRequest>[1]>;

const MULTIPART_PREFIX =
  `--${BOUNDARY}\r\n` +
  'Content-Disposition: form-data; name="file"; filename="notes.txt"\r\n' +
  "Content-Type: text/plain\r\n\r\n" +
  "hello\r\n" +
  `--${BOUNDARY}--\r\n`;

function multipartHeaders(cookie: string): Record<string, string> {
  return {
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    "sec-fetch-site": "same-origin",
    origin: "http://localhost",
    cookie: `${SESSION_COOKIE}=${cookie}`,
  };
}

/** An ordinary, complete upload. */
function normalUpload(cookie: string): NextRequest {
  return new NextRequest("http://localhost/api/conversations/c_1/uploads", {
    method: "POST",
    headers: multipartHeaders(cookie),
    body: MULTIPART_PREFIX,
  });
}

/**
 * A body that trickles (or stalls) and never closes: the slow-loris shape.
 * `intervalMs === null` sends the multipart prefix once and then nothing.
 */
function slowUpload(cookie: string, intervalMs: number | null): NextRequest {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(MULTIPART_PREFIX));
      if (intervalMs === null) return;
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode("x"));
        } catch {
          // The reader was cancelled (the deadline fired): stop dripping.
          if (timer !== undefined) clearInterval(timer);
        }
      }, intervalMs);
    },
    cancel() {
      if (timer !== undefined) clearInterval(timer);
    },
  });
  return new NextRequest("http://localhost/api/conversations/c_1/uploads", {
    method: "POST",
    headers: multipartHeaders(cookie),
    body: stream,
    duplex: "half",
  } as unknown as NextRequestInit);
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  // A turn answers with an SSE stream; the session exchange with a token.
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/api/session")) {
      return jsonResponse({ user: { id: 1 }, token: token("minted") });
    }
    return new Response("data: {}\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  resetProxySlots();
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorLog.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/**
 * Sends `count` turns for one session, each claiming a different address, and
 * returns the statuses in order. The response body of a stream is cancelled so
 * the turn slot (one per session) is free for the next request.
 */
async function turns(
  cookie: string,
  count: number,
  headers: (i: number) => Record<string, string> | undefined = () => undefined,
): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const res = await messagesPost(turnRequest(cookie, headers(i)), context("c_1"));
    statuses.push(res.status);
    await res.body?.cancel();
  }
  return statuses;
}

// ---------------------------------------------------------------------------
// F1 — the throttle identity
// ---------------------------------------------------------------------------

describe("F1: the turn budget follows the session, not a header", () => {
  it("gives two sessions independent budgets with no trusted header", async () => {
    // No TRUSTED_CLIENT_IP_HEADER: this deployment. On the reviewed build both
    // sessions collapsed into "unknown", so A's burst 429'd B immediately.
    expect(await turns(token("a1"), 12)).toEqual(Array(12).fill(200));
    expect(await turns(token("a1"), 1)).toEqual([429]);

    // B has its own budget and is not affected by A having spent hers.
    expect(await turns(token("b1"), 1)).toEqual([200]);
  });

  it("does not let a spoofed CF-Connecting-IP mint buckets for one session", async () => {
    // Thirteen turns from one session, each naming a different address. On the
    // reviewed build each name was a fresh bucket, so all thirteen were
    // admitted; here they all count against the one session.
    const statuses = await turns(token("a2"), 13, (i) => ({
      "cf-connecting-ip": `198.51.100.${i + 1}`,
    }));

    expect(statuses.slice(0, 12)).toEqual(Array(12).fill(200));
    expect(statuses[12]).toBe(429);
  });

  it("does not let a spoofed header drain another session's bucket", async () => {
    const spoof = { "cf-connecting-ip": "7.7.7.7" };

    expect(await turns(token("a3"), 12, () => spoof)).toEqual(Array(12).fill(200));
    // A named the victim's address for every turn; B is untouched by it.
    expect(await turns(token("b3"), 1, () => spoof)).toEqual([200]);
    // And A is still limited, so the header bought her nothing either.
    expect(await turns(token("a3"), 1, () => spoof)).toEqual([429]);
  });
});

describe("F1: an explicitly trusted header keys the anonymous exchange", () => {
  it("gives two addresses independent budgets", async () => {
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "cf-connecting-ip");

    for (let i = 0; i < 6; i += 1) {
      const res = await sessionPost(sessionRequest({ "cf-connecting-ip": "198.51.100.7" }));
      expect(res.status, `request ${i + 1}`).toBe(200);
    }
    const limited = await sessionPost(sessionRequest({ "cf-connecting-ip": "198.51.100.7" }));
    expect(limited.status).toBe(429);

    const other = await sessionPost(sessionRequest({ "cf-connecting-ip": "198.51.100.8" }));
    expect(other.status).toBe(200);
  });

  it("still applies the app-wide ceiling across addresses", async () => {
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "cf-connecting-ip");
    // A burst of two tokens, so the ceiling is reachable in three requests.
    vi.stubEnv("ORDO_SESSION_GLOBAL_PER_MINUTE", "20");

    const first = await sessionPost(sessionRequest({ "cf-connecting-ip": "198.51.100.9" }));
    const second = await sessionPost(sessionRequest({ "cf-connecting-ip": "198.51.100.9" }));
    expect([first.status, second.status]).toEqual([200, 200]);

    // A third address has a full budget of its own, but the app-wide one is
    // spent: the ceiling bounds the total, not just each identity.
    const third = await sessionPost(sessionRequest({ "cf-connecting-ip": "203.0.113.9" }));
    expect(third.status).toBe(429);
    expect(await third.json()).toEqual({ code: "rate_limited" });
  });
});

describe("F1: with no trusted header the anonymous exchange is app-wide", () => {
  it("cannot be multiplied by rotating a spoofed header", async () => {
    // A burst of one token.
    vi.stubEnv("ORDO_SESSION_GLOBAL_PER_MINUTE", "10");

    const first = await sessionPost(sessionRequest({ "cf-connecting-ip": "10.0.0.1" }));
    expect(first.status).toBe(200);

    // If the header minted a bucket per value, this second address would pass.
    const second = await sessionPost(
      sessionRequest({ "cf-connecting-ip": "10.0.0.2", "x-forwarded-for": "10.0.0.2" }),
    );
    expect(second.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// F2 — the upload body deadline
// ---------------------------------------------------------------------------

describe("F2: a body that never finishes cannot hold an upload slot", () => {
  it("cuts a trickling body at the deadline and releases the slot", async () => {
    vi.stubEnv("ORDO_BODY_READ_TIMEOUT_MS", "60");

    const started = Date.now();
    const res = await uploadsPost(slowUpload(token("slow1"), 5), context("c_1"));

    expect(res.status).toBe(408);
    expect(await res.json()).toEqual({ code: "bad_request" });
    // Cut at the deadline, not at the drip's own pace.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(jsonResponse({ filename: "notes.txt" }));
    const normal = await uploadsPost(normalUpload(token("other1")), context("c_1"));
    expect(normal.status).toBe(200);
  });

  it("frees every global slot after four half-open uploads", async () => {
    vi.stubEnv("ORDO_BODY_READ_TIMEOUT_MS", "60");

    // 4 is the process-wide cap: on the reviewed build these four sockets held
    // every slot, and every later upload from any session answered 429.
    const held = await Promise.all(
      ["a", "b", "c", "d"].map((tag) =>
        uploadsPost(slowUpload(token(`hold${tag}`), null), context("c_1")),
      ),
    );
    expect(held.map((res) => res.status)).toEqual([408, 408, 408, 408]);

    fetchMock.mockResolvedValueOnce(jsonResponse({ filename: "notes.txt" }));
    const normal = await uploadsPost(normalUpload(token("after1")), context("c_1"));
    expect(normal.status).toBe(200);
  });
});
