import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as linkPost } from "@/app/api/conversations/[cid]/files/[filename]/link/route";
import { readDownloadToken } from "@/lib/download-token";
import { SESSION_COOKIE } from "@/lib/session";

// POST /api/conversations/[cid]/files/[filename]/link — mints the signed,
// cookie-less URL Telegram's native download fetch needs. Auth is the session
// cookie; the response is `{ url }` whose `?t=` token seals the session.

const TOKEN = "payload.signature";

function request(withSession = true): NextRequest {
  return new NextRequest(
    "http://localhost/api/conversations/c_1/files/main.py/link",
    {
      method: "POST",
      headers: withSession ? { cookie: `${SESSION_COOKIE}=${TOKEN}` } : {},
    },
  );
}

const context = {
  params: Promise.resolve({ cid: "c_1", filename: "main.py" }),
};

beforeEach(() => {
  vi.stubEnv("ORDO_API_KEY", "test-service-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/conversations/[cid]/files/[filename]/link", () => {
  it("401s without a session cookie", async () => {
    const res = await linkPost(request(false), context);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ code: "bad_session" });
  });

  it("returns a signed URL (relative) sealing the session", async () => {
    const res = await linkPost(request(), context);
    expect(res.status).toBe(200);

    const { url } = (await res.json()) as { url: string };
    // Relative on purpose: the client resolves it against the public origin.
    expect(url.startsWith("/api/")).toBe(true);
    const parsed = new URL(url, "http://localhost");
    expect(parsed.pathname).toBe("/api/conversations/c_1/files/main.py");

    const token = parsed.searchParams.get("t");
    expect(token).toBeTruthy();
    expect(readDownloadToken(token!)).toMatchObject({
      cid: "c_1",
      filename: "main.py",
      session: TOKEN,
    });
  });
});
