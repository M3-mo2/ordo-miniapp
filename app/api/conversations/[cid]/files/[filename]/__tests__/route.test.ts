import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as fileGet } from "@/app/api/conversations/[cid]/files/[filename]/route";
import { mintDownloadToken } from "@/lib/download-token";
import { SESSION_COOKIE } from "@/lib/session";

// The file-download pipe-through proxy route (docs/miniapp-api.md §4
// `GET /api/conversations/{cid}/files/{filename}`, §8(e)).
//
// Browser → this Next.js route → Ordo (no CORS, the service key is server-only).
// The route:
//   - 401s `{ code: "bad_session" }` on a missing cookie **without** calling Ordo,
//   - forwards the session bearer and the encoded filename to Ordo,
//   - pipes the raw bytes + `Content-Disposition`/`Content-Type` back verbatim,
//   - passes through `404 not_found` (bad/foreign name or missing file),
//   - maps a non-Ordo failure to `502 { code: "error" }`.
//
// There is deliberately **no** gate or balance check: ownership is the only
// pre-check, so a broke user can still download a file they already produced.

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

/** An Ordo 200 download: raw bytes with the download headers set. */
function bytesResponse(
  bytes: Uint8Array,
  contentType: string,
  filename: string,
): Response {
  // Copy into a plain ArrayBuffer so the body is a concrete `BodyInit`.
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Response(buffer, {
    status: 200,
    headers: {
      "content-type": contentType,
      "content-disposition": `attachment; filename="${filename}"`,
      // Ordo declares the length; the proxy must forward it or Telegram's native
      // downloader can't find the file's end (truncated → corrupt archive).
      "content-length": String(bytes.byteLength),
      etag: '"abc123"',
      "last-modified": "Fri, 23 Oct 2026 14:55:27 GMT",
    },
  });
}

function request(
  cid: string,
  filename: string,
  options: { withSession?: boolean; token?: string; origin?: string } = {},
): NextRequest {
  const { withSession = true } = options;
  const query = options.token ? `?t=${encodeURIComponent(options.token)}` : "";
  const headers: Record<string, string> = withSession
    ? { cookie: `${SESSION_COOKIE}=${TOKEN}` }
    : {};
  if (options.origin) headers.origin = options.origin;
  return new NextRequest(
    `http://localhost/api/conversations/${cid}/files/${encodeURIComponent(filename)}${query}`,
    {
      method: "GET",
      headers,
    },
  );
}

/** Next 16 dynamic route context: `params` is a Promise of the route params. */
function context(
  cid: string,
  filename: string,
): { params: Promise<{ cid: string; filename: string }> } {
  return { params: Promise.resolve({ cid, filename }) };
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

describe("GET /api/conversations/[cid]/files/[filename]", () => {
  it("401s without a session and does not call Ordo", async () => {
    const res = await fileGet(
      request("c1", "main.py", { withSession: false }),
      context("c1", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the session and the encoded filename, and pipes the bytes", async () => {
    const bytes = new TextEncoder().encode("print('hi')\n");
    fetchMock.mockResolvedValueOnce(
      bytesResponse(bytes, "text/x-python", "main.py"),
    );

    const res = await fileGet(
      request("c_9f2a1b", "main.py", { origin: "https://web.telegram.org" }),
      context("c_9f2a1b", "main.py"),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("print('hi')\n");
    expect(res.headers.get("content-type")).toBe("text/x-python");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="main.py"',
    );
    // The framing/caching headers are forwarded verbatim, so Telegram's native
    // downloader sees the declared length (a missing Content-Length makes Next
    // re-frame as chunked and the saved archive is truncated).
    expect(res.headers.get("content-length")).toBe(
      String(new TextEncoder().encode("print('hi')\n").byteLength),
    );
    expect(res.headers.get("etag")).toBe('"abc123"');
    expect(res.headers.get("last-modified")).toBe(
      "Fri, 23 Oct 2026 14:55:27 GMT",
    );
    // Telegram's WebApp.downloadFile reads the URL from the web client origin,
    // and Telegram Web ships several hosts — echo the caller, not one fixed host.
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://web.telegram.org",
    );
    expect(res.headers.get("vary")).toBe("Origin");

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(
      `${ORDO_URL}/api/conversations/c_9f2a1b/files/main.py`,
    );
    expect(init?.method).toBe("GET");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("x-api-key")).toBe(API_KEY);
  });

  it("pipes a zip bundle with its content type", async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    fetchMock.mockResolvedValueOnce(
      bytesResponse(zip, "application/zip", "files.zip"),
    );

    const res = await fileGet(
      request("c1", "files.zip"),
      context("c1", "files.zip"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="files.zip"',
    );
  });

  it("passes through a 404 not_found for a bad or missing file", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "not_found" }, 404));

    const res = await fileGet(
      request("c1", "missing.py"),
      context("c1", "missing.py"),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
  });

  it("maps a non-Ordo failure to 502 error without leaking internals", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8080"));

    const res = await fileGet(request("c1", "main.py"), context("c1", "main.py"));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
  });

  it("accepts a signed ?t= token for Telegram's cookie-less native fetch", async () => {
    const token = mintDownloadToken("c1", "main.py", TOKEN);
    const bytes = new TextEncoder().encode("print('hi')\n");
    fetchMock.mockResolvedValueOnce(
      bytesResponse(bytes, "text/x-python", "main.py"),
    );

    const res = await fileGet(
      request("c1", "main.py", { withSession: false, token }),
      context("c1", "main.py"),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("print('hi')\n");
    const headers = new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects a token minted for a different file", async () => {
    const token = mintDownloadToken("c1", "other.py", TOKEN);

    const res = await fileGet(
      request("c1", "main.py", { withSession: false, token }),
      context("c1", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a token minted for a different conversation", async () => {
    const token = mintDownloadToken("c1", "main.py", TOKEN);

    const res = await fileGet(
      request("c2", "main.py", { withSession: false, token }),
      context("c2", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an expired token with bad_session, not a 500", async () => {
    const token = mintDownloadToken("c1", "main.py", TOKEN);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 301_000);
    try {
      const res = await fileGet(
        request("c1", "main.py", { withSession: false, token }),
        context("c1", "main.py"),
      );

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ code: "bad_session" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a garbage token with bad_session, not a 500", async () => {
    const res = await fileGet(
      request("c1", "main.py", { withSession: false, token: "not-a-token" }),
      context("c1", "main.py"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["../etc/passwd", "..\\etc\\passwd", "a/b", "notes%2Etxt"])(
    "refuses a sealed traversal name %j before Ordo",
    async (name) => {
      const token = mintDownloadToken("c1", name, TOKEN);

      const res = await fileGet(
        request("c1", name, { withSession: false, token }),
        context("c1", name),
      );

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "not_found" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("echoes the requesting Telegram Web host and nothing else", async () => {
    for (const origin of [
      "https://webk.telegram.org",
      "https://weba.telegram.org",
      "https://webz.telegram.org",
    ]) {
      fetchMock.mockResolvedValueOnce(
        bytesResponse(new TextEncoder().encode("x"), "text/plain", "f.txt"),
      );
      const res = await fileGet(
        request("c_9f2a1b", "f.txt", { origin }),
        context("c_9f2a1b", "f.txt"),
      );
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    }

    fetchMock.mockResolvedValueOnce(
      bytesResponse(new TextEncoder().encode("x"), "text/plain", "f.txt"),
    );
    const evil = await fileGet(
      request("c_9f2a1b", "f.txt", { origin: "https://webk.telegram.org.evil.io" }),
      context("c_9f2a1b", "f.txt"),
    );
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("never writes the minted token to the log", async () => {
    const token = mintDownloadToken("c1", "main.py", TOKEN);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

    const res = await fileGet(
      request("c1", "main.py", { withSession: false, token }),
      context("c1", "main.py"),
    );
    log.mockRestore();

    expect(res.status).toBe(502);
    const logged = log.mock.calls.flat().map(String).join("\n");
    expect(logged).not.toContain(token);
  });
});
