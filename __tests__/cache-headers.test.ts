import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import nextConfig from "@/next.config";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as messagesPost } from "@/app/api/conversations/[cid]/messages/route";
import { POST as cspReportPost } from "@/app/api/csp-report/route";
import { resetCspReportBudget } from "@/lib/csp";
import { resetProxySlots } from "@/lib/route-helpers";
import { SESSION_COOKIE } from "@/lib/session";

const IMMUTABLE = "public, max-age=31536000, immutable";
const SSE = "no-cache, no-transform";

type Header = { key: string; value: string };
type HeadersEntry = { source: string; headers: Header[] };

async function headerEntries(): Promise<HeadersEntry[]> {
  return ((await nextConfig.headers?.()) ?? []) as HeadersEntry[];
}

function matches(source: string, path: string): boolean {
  if (source === "/") return path === "/";
  if (source === "/api/:path*") {
    return path === "/api" || path.startsWith("/api/");
  }
  if (source === "/(.*)") return true;
  throw new Error(`unhandled headers() source: ${source}`);
}

async function configuredCacheControl(path: string): Promise<string | undefined> {
  let value: string | undefined;
  for (const entry of await headerEntries()) {
    if (!matches(entry.source, path)) continue;
    const header = entry.headers.find(
      (candidate) => candidate.key.toLowerCase() === "cache-control",
    );
    if (header !== undefined) value = header.value;
  }
  return value;
}

async function effectiveCacheControl(path: string): Promise<string | undefined> {
  if (path.startsWith("/_next/static/")) {
    return (await configuredCacheControl(path)) ?? IMMUTABLE;
  }
  if (/^\/api\/conversations\/[^/]+\/messages$/.test(path)) return SSE;
  return configuredCacheControl(path);
}

const CLASSES: ReadonlyArray<{ name: string; path: string; expected: string }> = [
  {
    name: "immutable JavaScript chunk",
    path: "/_next/static/chunks/2qvx9cvdob30_.js",
    expected: IMMUTABLE,
  },
  {
    name: "immutable font",
    path: "/_next/static/media/35a31ebad3e15f14-s.p.0c7ha31nuacbu.woff2",
    expected: IMMUTABLE,
  },
  { name: "HTML page", path: "/", expected: "no-store" },
  { name: "authenticated /api/me", path: "/api/me", expected: "no-store" },
  {
    name: "authenticated /api/conversations",
    path: "/api/conversations",
    expected: "no-store",
  },
  { name: "authenticated /api/gate", path: "/api/gate", expected: "no-store" },
  {
    name: "SSE stream",
    path: "/api/conversations/c_9f2a1b/messages",
    expected: SSE,
  },
  {
    name: "upload",
    path: "/api/conversations/c_9f2a1b/uploads",
    expected: "no-store",
  },
  { name: "CSP report sink", path: "/api/csp-report", expected: "no-store" },
  { name: "health", path: "/api/health", expected: "no-store" },
  { name: "readiness", path: "/api/ready", expected: "no-store" },
];

const API_PATHS = [
  "/api/me",
  "/api/conversations",
  "/api/conversations/c_9f2a1b",
  "/api/conversations/c_9f2a1b/messages",
  "/api/conversations/c_9f2a1b/stop",
  "/api/conversations/c_9f2a1b/uploads",
  "/api/gate",
  "/api/gate/check",
  "/api/session",
  "/api/csp-report",
  "/api/health",
  "/api/ready",
];

describe("cache headers", () => {
  it.each(CLASSES)("$name at $path is $expected", async ({ path, expected }) => {
    expect(await effectiveCacheControl(path)).toBe(expected);
  });

  it("gives every /api route a no-store default in next.config", async () => {
    for (const path of API_PATHS) {
      expect(await configuredCacheControl(path), path).toBe("no-store");
    }
  });

  it("leaves immutable assets to Next's own immutable default", async () => {
    expect(
      await configuredCacheControl("/_next/static/chunks/2qvx9cvdob30_.js"),
    ).toBeUndefined();
    expect(
      await configuredCacheControl(
        "/_next/static/media/35a31ebad3e15f14-s.p.0c7ha31nuacbu.woff2",
      ),
    ).toBeUndefined();
  });

  it("sets no-store directly on health and the CSP sink", async () => {
    expect(healthGet().headers.get("cache-control")).toBe("no-store");

    resetCspReportBudget();
    const res = await cspReportPost(
      new NextRequest("http://localhost/api/csp-report", {
        method: "POST",
        headers: { "content-type": "application/csp-report" },
        body: "{}",
      }),
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("SSE stream cache headers", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.stubEnv("ORDO_API_URL", "https://ordo.example.test");
    vi.stubEnv("ORDO_API_KEY", "test-service-key");
    resetProxySlots();
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("overrides the API no-store default with no-cache, no-transform", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("event: done\n\n"));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const req = new NextRequest(
      "http://localhost/api/conversations/c_9f2a1b/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          cookie: `${SESSION_COOKIE}=payload.signature`,
        },
        body: JSON.stringify({ text: "hello" }),
      },
    );

    const res = await messagesPost(req, {
      params: Promise.resolve({ cid: "c_9f2a1b" }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(SSE);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    await res.body?.cancel();
  });
});
