import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOWNLOAD_TOKEN_PARAM,
  mintDownloadToken,
  readDownloadSession,
  readDownloadToken,
} from "@/lib/download-token";
import type { NextRequest } from "next/server";

// lib/download-token.ts — the signed, expiring, file-scoped token that lets
// Telegram's **cookie-less** native download authenticate (docs/miniapp-api.md
// §8(e)). The token is AES-256-GCM sealed under a key derived from
// `ORDO_API_KEY`, and carries the Ordo session so the fetch needs no cookie.

const KEY = "test-service-key";

function requestWithToken(token: string): NextRequest {
  const url = `http://localhost/api/conversations/c_1/files/main.py?${DOWNLOAD_TOKEN_PARAM}=${encodeURIComponent(token)}`;
  return { nextUrl: new URL(url) } as NextRequest;
}

beforeEach(() => {
  vi.stubEnv("ORDO_API_KEY", KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("mintDownloadToken / readDownloadToken", () => {
  it("round-trips the cid, filename and session", () => {
    const token = mintDownloadToken("c_1", "main.py", "payload.sig");

    expect(readDownloadToken(token)).toMatchObject({
      cid: "c_1",
      filename: "main.py",
      session: "payload.sig",
    });
  });

  it("rejects a tampered token", () => {
    const token = mintDownloadToken("c_1", "main.py", "payload.sig");
    const [iv, ciphertext, tag] = token.split(".");
    // Flip the ciphertext: the GCM tag must fail verification.
    const flipped = `${iv}.${ciphertext.slice(0, -2)}AA.${tag}`;

    expect(readDownloadToken(flipped)).toBeNull();
  });

  it("rejects a token signed with a different key", () => {
    const token = mintDownloadToken("c_1", "main.py", "payload.sig");
    vi.stubEnv("ORDO_API_KEY", "another-key");

    expect(readDownloadToken(token)).toBeNull();
  });

  it("rejects a malformed token", () => {
    expect(readDownloadToken("not-a-token")).toBeNull();
    expect(readDownloadToken("a.b")).toBeNull();
  });

  it("rejects an expired token", () => {
    const token = mintDownloadToken("c_1", "main.py", "payload.sig");
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 301_000);
    try {
      expect(readDownloadToken(token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readDownloadSession", () => {
  it("prefers the cookie when present", () => {
    const req = requestWithToken(mintDownloadToken("c_1", "main.py", "other"));
    expect(readDownloadSession(req, "c_1", "main.py", "cookie.sig")).toBe(
      "cookie.sig",
    );
  });

  it("falls back to the token's sealed session", () => {
    const req = requestWithToken(mintDownloadToken("c_1", "main.py", "sealed.sig"));
    expect(readDownloadSession(req, "c_1", "main.py", null)).toBe("sealed.sig");
  });

  it("rejects a token minted for a different file", () => {
    const req = requestWithToken(mintDownloadToken("c_1", "other.py", "sealed.sig"));
    expect(readDownloadSession(req, "c_1", "main.py", null)).toBeNull();
  });

  it("returns null when there is neither cookie nor token", () => {
    const req = { nextUrl: new URL("http://localhost/x") } as NextRequest;
    expect(readDownloadSession(req, "c_1", "main.py", null)).toBeNull();
  });
});
