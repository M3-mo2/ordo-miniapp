import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as fileGet } from "@/app/api/conversations/[cid]/files/[name]/route";
import { SESSION_COOKIE } from "@/lib/session";

const ORDO_URL = "https://ordo.example.test";
const API_KEY = "test-service-key";
const TOKEN = "payload.signature";

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

type Context = { params: Promise<{ cid: string; name?: string }> };

function request(path: string, withSession = true): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "GET",
    headers: withSession ? { cookie: `${SESSION_COOKIE}=${TOKEN}` } : {},
  });
}

function context(cid: string, name?: string): Context {
  return { params: Promise.resolve(name === undefined ? { cid } : { cid, name }) };
}

function fileResponse(
  body: string,
  headers: Record<string, string> = { "content-type": "text/plain" },
): Response {
  return new Response(body, { status: 200, headers });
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

describe("GET /api/conversations/[cid]/files/[name]", () => {
  it("401s without a session and does not call Ordo", async () => {
    const res = await fileGet(
      request("/api/conversations/c1/files/notes.txt", false),
      context("c1", "notes.txt"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the encoded name and the session to Ordo", async () => {
    fetchMock.mockResolvedValueOnce(fileResponse("file body"));

    const res = await fileGet(
      request("/api/conversations/c_9f2a1b/files/notes%20report.txt"),
      context("c_9f2a1b", "notes report.txt"),
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("file body");

    const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
    expect(String(url)).toBe(
      `${ORDO_URL}/api/conversations/c_9f2a1b/files/notes%20report.txt`,
    );
    expect(init?.method).toBe("GET");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("x-api-key")).toBe(API_KEY);
  });

  it.each([
    "..%2fetc%2fpasswd",
    "../etc/passwd",
    "a/b",
    "a%2Fb",
    "a\\b",
    "a\0b",
    "notes%2Etxt",
    "%252e%252e%252fetc%252fpasswd",
  ])("rejects %j before Ordo", async (name) => {
    const res = await fileGet(
      request(`/api/conversations/c1/files/${encodeURIComponent(name)}`),
      context("c1", name),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a traversal taken from the request path when params are absent", async () => {
    const res = await fileGet(
      request("/api/conversations/c1/files/..%2fetc%2fpasswd"),
      context("c1"),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes content-type and content-length through", async () => {
    fetchMock.mockResolvedValueOnce(
      fileResponse("zipbytes", {
        "content-type": "application/zip",
        "content-length": "8",
      }),
    );

    const res = await fileGet(
      request("/api/conversations/c1/files/bundle.zip"),
      context("c1", "bundle.zip"),
    );

    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-length")).toBe("8");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="bundle.zip"',
    );
  });

  it("always sets no-store", async () => {
    fetchMock.mockResolvedValueOnce(fileResponse("body"));

    const res = await fileGet(
      request("/api/conversations/c1/files/notes.txt"),
      context("c1", "notes.txt"),
    );

    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("maps an upstream 404 to the not_found envelope", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await fileGet(
      request("/api/conversations/c1/files/missing.txt"),
      context("c1", "missing.txt"),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "not_found" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("maps an upstream 401 to bad_session", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "bad_session" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await fileGet(
      request("/api/conversations/c1/files/notes.txt"),
      context("c1", "notes.txt"),
    );

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
  });

  it("maps a non-Ordo failure to 502 error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

    const res = await fileGet(
      request("/api/conversations/c1/files/notes.txt"),
      context("c1", "notes.txt"),
    );

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: "error" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
