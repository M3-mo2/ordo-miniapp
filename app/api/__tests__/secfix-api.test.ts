import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { File as NodeFile, Blob as NodeBlob } from "node:buffer";
import { POST as uploadsPost } from "@/app/api/conversations/[cid]/uploads/route";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as linkPost } from "@/app/api/conversations/[cid]/files/[filename]/link/route";
import { GET as fileGet } from "@/app/api/conversations/[cid]/files/[filename]/route";
import { GET as meGet } from "@/app/api/me/route";
import { POST as conversationsPost } from "@/app/api/conversations/route";
import { POST as sessionPost } from "@/app/api/session/route";
import { POST as cspPost } from "@/app/api/csp-report/route";
import { ordoFetch } from "@/lib/ordo";
import { SESSION_COOKIE } from "@/lib/session";
import { resetCspReportBudget } from "@/lib/csp";
import { resetProxySlots } from "@/lib/route-helpers";
import { resetOriginWarningForTests } from "@/lib/route-helpers";
import { resetRequestLimits } from "@/lib/request-limits";

// Regression tests for the API security findings
// (~/specs/security-api.md, task ~/specs/miniapp-secfix-api.md).
//
// Every one of these fails on `b1676a4` and passes after the fix. They assert
// behaviour — status codes, whether the upstream mock was called, whether the
// request body was drained — not implementation details.

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "T1.1797857923.mac";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function context(cid: string): { params: Promise<Record<string, string>> } {
  return { params: Promise.resolve({ cid }) };
}

function fileContext(cid: string, filename: string): { params: Promise<Record<string, string>> } {
  return { params: Promise.resolve({ cid, filename }) };
}

/** A JSON POST with a session cookie and the browser's same-origin statement. */
function jsonRequest(
  path: string,
  body: unknown,
  options: { cookie?: string | null; identity?: string; method?: string } = {},
): NextRequest {
  const { cookie = TOKEN, identity, method = "POST" } = options;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
    origin: "http://localhost",
  };
  if (cookie !== null) headers.cookie = `${SESSION_COOKIE}=${cookie}`;
  if (identity !== undefined) headers["cf-connecting-ip"] = identity;
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

const BOUNDARY = "----secfixBoundary";

/** A one-part multipart body with an arbitrary Content-Disposition value. */
function multipartBody(disposition: string, content = "hello"): string {
  return (
    `--${BOUNDARY}\r\n` +
    `Content-Disposition: form-data; ${disposition}\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    `${content}\r\n` +
    `--${BOUNDARY}--\r\n`
  );
}

function uploadRequest(
  disposition: string,
  options: {
    cookie?: string | null;
    identity?: string;
    contentLength?: number;
    body?: string;
  } = {},
): NextRequest {
  const { cookie = TOKEN, identity, body = multipartBody(disposition) } = options;
  const headers: Record<string, string> = {
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    "sec-fetch-site": "same-origin",
    origin: "http://localhost",
  };
  if (cookie !== null) headers.cookie = `${SESSION_COOKIE}=${cookie}`;
  if (identity !== undefined) headers["cf-connecting-ip"] = identity;
  return new NextRequest("http://localhost/api/conversations/c_1/uploads", {
    method: "POST",
    headers,
    body,
  });
}

function streamingUpload(
  stream: ReadableStream<Uint8Array>,
  options: { cookie?: string | null; identity?: string } = {},
): NextRequest {
  const { cookie = "garbage", identity } = options;
  const headers: Record<string, string> = {
    "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
    "sec-fetch-site": "same-origin",
    origin: "http://localhost",
  };
  if (cookie !== null) headers.cookie = `${SESSION_COOKIE}=${cookie}`;
  if (identity !== undefined) headers["cf-connecting-ip"] = identity;
  return new NextRequest("http://localhost/api/conversations/c_1/uploads", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as unknown as NonNullable<ConstructorParameters<typeof NextRequest>[1]>);
}

const originalFile = globalThis.File;
const originalBlob = globalThis.Blob;
const originalFormData = globalThis.FormData;

/** Node's FormData constructor: jsdom's append() drops a Node File's name. */
async function nodeFormDataConstructor(): Promise<typeof FormData> {
  const parsed = await new Response(
    '--P\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n--P--\r\n',
    { headers: { "content-type": "multipart/form-data; boundary=P" } },
  ).formData();
  return parsed.constructor as typeof FormData;
}

beforeEach(async () => {
  globalThis.File = NodeFile as unknown as typeof File;
  globalThis.Blob = NodeBlob as unknown as typeof Blob;
  globalThis.FormData = await nodeFormDataConstructor();

  vi.stubEnv("ORDO_API_URL", ORDO_URL);
  vi.stubEnv("ORDO_API_KEY", API_KEY);
  fetchMock = vi.fn<typeof fetch>();
  fetchMock.mockImplementation(async () => jsonResponse({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  resetProxySlots();
  resetRequestLimits();
  resetCspReportBudget();
  resetOriginWarningForTests();
});

afterEach(() => {
  globalThis.File = originalFile;
  globalThis.Blob = originalBlob;
  globalThis.FormData = originalFormData;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The multipart form the route handed to Ordo (never the original bytes). */
function forwardedForm(): FormData {
  const body = fetchMock.mock.calls.at(-1)?.[1]?.body;
  expect(body).toBeInstanceOf(FormData);
  return body as FormData;
}

// ---------------------------------------------------------------------------
// P1 — the dual filename/filename* bypass
// ---------------------------------------------------------------------------

describe("P1: upload names are read from the raw part headers", () => {
  it("400s a body whose filename and filename* disagree (traversal first)", async () => {
    const res = await uploadsPost(
      uploadRequest(
        `name="file"; filename="../../etc/passwd"; filename*=UTF-8''ok.txt`,
      ),
      context("c_1"),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "bad_upload" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("400s the reversed disagreement too", async () => {
    const res = await uploadsPost(
      uploadRequest(
        `name="file"; filename="ok.txt"; filename*=UTF-8''%2e%2e%2fetc%2fpasswd`,
      ),
      context("c_1"),
    );

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["../../etc/passwd", "evil.txt.", "evil.txt "])(
    "400s the raw name %j",
    async (name) => {
      const res = await uploadsPost(
        uploadRequest(`name="file"; filename="${name}"`),
        context("c_1"),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: "bad_upload" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("forwards the Unicode name exactly as sent", async () => {
    const filename = "تقرير.pdf";
    const res = await uploadsPost(
      uploadRequest(`name="file"; filename="${filename}"`),
      context("c_1"),
    );

    expect(res.status).toBe(200);
    const sent = forwardedForm();
    const uploaded = sent.get("file") as File;
    expect(uploaded.name).toBe(filename);
    expect(await uploaded.text()).toBe("hello");
  });

  it("normalises a decomposed name to NFC before forwarding it", async () => {
    // macOS sends `e` + U+0301; the stored/forwarded name must be `é`.
    const res = await uploadsPost(
      uploadRequest('name="file"; filename="e\u0301vil.txt"'),
      context("c_1"),
    );

    expect(res.status).toBe(200);
    const uploaded = forwardedForm().get("file") as File;
    expect(uploaded.name).toBe("évil.txt");
    expect(uploaded.name.normalize("NFC")).toBe(uploaded.name);
  });
});

// ---------------------------------------------------------------------------
// P2 — unauthenticated memory exhaustion
// ---------------------------------------------------------------------------

describe("P2: uploads are authenticated and bounded before the body is read", () => {
  it("401s an invalid cookie without pulling a byte of the body", async () => {
    // 21 MB available; a route that authenticates first must not read it. The
    // Request may prime one chunk when it is constructed, so the assertion is
    // on bytes consumed, not on the reader being untouched at construction.
    let bytes = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (bytes >= 21 * 1024 * 1024) {
          controller.close();
          return;
        }
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });

    const res = await uploadsPost(streamingUpload(stream), context("c_1"));

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(bytes).toBeLessThan(2 * 1024 * 1024);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("429s an upload past the process-wide cap, then accepts one after release", async () => {
    vi.stubEnv("ORDO_MAX_CONCURRENT_UPLOADS", "2");
    let releaseUpstream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    fetchMock.mockImplementation(async () => {
      await gate;
      return jsonResponse({ filename: "ok.txt" });
    });

    // Different sessions (the per-session upload slot is 1). The cap under test
    // is the process-wide one: the identity no longer merges callers, because
    // with no trusted header uploads key on the session (review F1).
    const identity = "203.0.113.10";
    const first = uploadsPost(
      uploadRequest('name="file"; filename="a.txt"', {
        identity,
        cookie: "T1.1797857923.mac",
      }),
      context("c_1"),
    );
    const second = uploadsPost(
      uploadRequest('name="file"; filename="b.txt"', {
        identity,
        cookie: "T2.1797857923.mac",
      }),
      context("c_1"),
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const third = await uploadsPost(
      uploadRequest('name="file"; filename="c.txt"', {
        identity,
        cookie: "T3.1797857923.mac",
      }),
      context("c_1"),
    );

    expect(third.status).toBe(429);
    expect(await third.json()).toEqual({ code: "too_many_uploads" });
    expect(third.headers.get("retry-after")).toBe("1");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    releaseUpstream();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);

    // The slot was released: the next upload from a different session succeeds.
    const fourth = await uploadsPost(
      uploadRequest('name="file"; filename="d.txt"', {
        identity,
        cookie: "T4.1797857923.mac",
      }),
      context("c_1"),
    );
    expect(fourth.status).toBe(200);
  });

  it("413s a 21 MB chunked body mid-stream, without calling Ordo", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(65);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 40) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });

    const res = await uploadsPost(
      streamingUpload(stream, { cookie: TOKEN }),
      context("c_1"),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ code: "file_too_large" });
    expect(fetchMock).not.toHaveBeenCalled();
    // The read stopped at the cap (20 MB + 64 KB) after ~21 chunks, not at the
    // end of the 40 MB the client was willing to send.
    expect(pulled).toBeLessThanOrEqual(23);
    expect(pulled).toBeLessThan(40);
  });
});

// ---------------------------------------------------------------------------
// P3 — the cross-site guard fails closed without APP_ORIGIN
// ---------------------------------------------------------------------------

describe("P3: APP_ORIGIN unset fails closed", () => {
  it("403s a spoofed Host/X-Forwarded-Host with a foreign Origin", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await conversationsPost(
      new NextRequest("http://localhost/api/conversations", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=${TOKEN}`,
          origin: "http://evil.example",
          "x-forwarded-host": "evil.example",
        },
      }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "forbidden" });
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("lets a proven same-origin browser request through", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: "c_new" }, 201));

    const res = await conversationsPost(
      new NextRequest("http://localhost/api/conversations", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=${TOKEN}`,
          origin: "http://localhost",
          "sec-fetch-site": "same-origin",
        },
      }),
    );

    expect(res.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// P4 — per-identity throttle on the anonymous exchange
// ---------------------------------------------------------------------------

describe("P4: /api/session has its own per-identity budget", () => {
  // The budget is per address only behind an edge that overwrites a header the
  // operator has named; that is the deployment this describe models (the
  // default, header-less deployment is covered in limits-identity.test.ts).
  beforeEach(() => {
    vi.stubEnv("TRUSTED_CLIENT_IP_HEADER", "cf-connecting-ip");
  });

  it("429s the 7th request in a burst with Retry-After, and leaves other identities alone", async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ user: { id: 1 }, token: TOKEN }),
    );
    const identity = "198.51.100.7";

    for (let i = 0; i < 6; i += 1) {
      const ok = await sessionPost(
        jsonRequest("/api/session", { initData: "good" }, { identity, cookie: null }),
      );
      expect(ok.status, `request ${i + 1}`).toBe(200);
    }

    const limited = await sessionPost(
      jsonRequest("/api/session", { initData: "good" }, { identity, cookie: null }),
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ code: "rate_limited" });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // A different identity has its own bucket.
    const other = await sessionPost(
      jsonRequest(
        "/api/session",
        { initData: "good" },
        { identity: "198.51.100.8", cookie: null },
      ),
    );
    expect(other.status).toBe(200);
  });

  it("throttled requests do not consume the global semaphore", async () => {
    vi.stubEnv("ORDO_MAX_CONCURRENT_REQUESTS", "1");
    fetchMock.mockImplementation(async () =>
      jsonResponse({ user: { id: 1 }, token: TOKEN }),
    );
    resetProxySlots();

    // Spend the whole session bucket first (each request takes and releases the
    // single global slot, so none of these are busy).
    const identity = "198.51.100.9";
    for (let i = 0; i < 6; i += 1) {
      const res = await sessionPost(
        jsonRequest("/api/session", { initData: "good" }, { identity, cookie: null }),
      );
      expect(res.status, `warm-up ${i + 1}`).toBe(200);
    }

    // Now occupy the only global slot with a different route. If a throttled
    // request tried to take a slot it would answer `busy`; it must answer
    // `rate_limited`, which proves it never reached admission.
    let releaseUpstream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    fetchMock.mockImplementation(async () => {
      await gate;
      return jsonResponse({ balance_cents: 1 });
    });
    const held = meGet(jsonRequest("/api/me", null, { method: "GET" }));
    const callsBefore = fetchMock.mock.calls.length;
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.length).toBe(callsBefore + 1),
    );

    const limited = await sessionPost(
      jsonRequest("/api/session", { initData: "good" }, { identity, cookie: null }),
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ code: "rate_limited" });

    releaseUpstream();
    expect((await held).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// P5 — the cookie is validated locally, before any upstream call
// ---------------------------------------------------------------------------

describe("P5: a cookie that is not a token never reaches Ordo", () => {
  it.each([
    ["empty", ""],
    ["garbage", "garbage"],
    ["empty segment", "T1..mac"],
    ["control byte", "T1.1797857923.mac%00"],
  ])("401s invalid_session for a %s cookie", async (_label, value) => {
    const res = await meGet(
      new NextRequest("http://localhost/api/me", {
        headers: { cookie: `${SESSION_COOKIE}=${value}` },
      }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a turn POST before any upstream call", async () => {
    const res = await messagesPost(
      jsonRequest("/api/conversations/c_1/messages", { text: "hi" }, { cookie: "garbage" }),
      context("c_1"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses to mint a download URL around a garbage session", async () => {
    const res = await linkPost(
      jsonRequest(
        "/api/conversations/c_1/files/main.py/link",
        {},
        { cookie: "garbage" },
      ),
      fileContext("c_1", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not forward a garbage cookie from the download route either", async () => {
    const res = await fileGet(
      new NextRequest("http://localhost/api/conversations/c_1/files/main.py", {
        headers: { cookie: `${SESSION_COOKIE}=garbage` },
      }),
      fileContext("c_1", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not use a garbage cookie as the session-exchange hint", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ user: { id: 1 }, token: TOKEN }),
    );

    const res = await sessionPost(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE}=garbage`,
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          origin: "http://localhost",
        },
        body: JSON.stringify({ initData: "good" }),
      }),
    );

    expect(res.status).toBe(200);
    // Exactly one call: the exchange. The garbage cookie was not sent to
    // `/api/me` as an account-switch hint.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/session");
  });
});

// ---------------------------------------------------------------------------
// P6 — a malformed Cookie header is a 401, not a 502 plus a stack
// ---------------------------------------------------------------------------

describe("P6: a byte fetch refuses in a header is refused locally", () => {
  it("maps a NUL-bearing cookie to 401 and logs no stack", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await meGet(
      new NextRequest("http://localhost/api/me", {
        headers: { cookie: `${SESSION_COOKIE}=T1.1797857923.mac%00` },
      }),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "invalid_session" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    // Any warning that is emitted must not carry the value.
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("1797857923");
    }

    error.mockRestore();
    warn.mockRestore();
  });

  it("the Ordo client refuses an unusable session before building the header", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(ordoFetch("/api/me", { session: "T1.1.mac\u0000" })).rejects.toMatchObject({
      name: "OrdoError",
      code: "invalid_session",
      status: 401,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// P7 — the CSP budget is keyed on the trusted identity and only parses count
// ---------------------------------------------------------------------------

describe("P7: /api/csp-report cannot be multiplied by rotating X-Forwarded-For", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const BODY = JSON.stringify({
    "csp-report": {
      "document-uri": "https://x/y",
      "violated-directive": "img-src",
      "blocked-uri": "https://evil.example/a.png",
    },
  });

  function cspRequest(headers: Record<string, string>, body = BODY): NextRequest {
    return new NextRequest("http://localhost/api/csp-report", {
      method: "POST",
      headers: {
        "content-type": "application/csp-report",
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      body,
    });
  }

  it("rotating X-Forwarded-For does not multiply the allowance", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // No trusted header, so no header is read at all: every request is the
    // same caller and draws on the one app-wide ceiling.
    vi.stubEnv("ORDO_CSP_REPORT_GLOBAL_PER_MINUTE", "5");

    for (let i = 0; i < 5; i += 1) {
      const res = await cspPost(cspRequest({ "x-forwarded-for": `10.10.${i}.1` }));
      expect(res.status).toBe(204);
    }
    expect(warn.mock.calls.length).toBe(5);

    warn.mockClear();
    const over = await cspPost(cspRequest({ "x-forwarded-for": "10.10.99.1" }));
    expect(over.status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("an unparseable body does not consume the budget", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let i = 0; i < 40; i += 1) {
      const res = await cspPost(cspRequest({ "x-forwarded-for": `10.10.${i}.1` }, "{"));
      expect(res.status).toBe(204);
    }
    expect(warn).not.toHaveBeenCalled();

    const valid = await cspPost(cspRequest({ "cf-connecting-ip": "192.0.2.5" }));
    expect(valid.status).toBe(204);
    expect(warn.mock.calls.length).toBe(1);

    warn.mockRestore();
  });
});
