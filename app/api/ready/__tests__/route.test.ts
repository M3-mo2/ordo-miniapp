import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `connection()` only exists inside a real request scope; in a unit test it is
// a no-op that stands in for "this route is dynamic".
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => undefined) };
});

import { connection } from "next/server";

import * as routeModule from "@/app/api/ready/route";
import { GET } from "@/app/api/ready/route";

// Sentinel values: the 503 body must never leak a value, a prefix or a hash.
const SENTINEL_URL = "https://ordo-sentinel.example.test";
const SENTINEL_KEY = "sentinel-service-key-do-not-leak";

const routeExports = routeModule as unknown as Record<string, unknown>;

describe("GET /api/ready", () => {
  beforeEach(() => {
    vi.stubEnv("ORDO_API_URL", SENTINEL_URL);
    vi.stubEnv("ORDO_API_KEY", SENTINEL_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opts into dynamic rendering", async () => {
    await GET();

    expect(connection).toHaveBeenCalled();
  });

  it("carries no route-segment config, which Next 16 rejects under cacheComponents", () => {
    // Re-adding `export const dynamic` or `revalidate` fails the production
    // build outright ("not compatible with nextConfig.cacheComponents"); this
    // assertion keeps that knowledge in the repo.
    expect(routeExports.dynamic).toBeUndefined();
    expect(routeExports.revalidate).toBeUndefined();
  });

  it("returns 200 and no-store when every required variable is set", async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(res.json()).resolves.toEqual({ ready: true, checks: { env: "ok" } });
  });

  it("returns 503 naming the missing variable, and never its value", async () => {
    vi.stubEnv("ORDO_API_KEY", "");

    const res = await GET();

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ ready: false, missing: ["ORDO_API_KEY"] });
    expect(body).not.toContain(SENTINEL_URL);
    expect(body).not.toContain(SENTINEL_KEY);
  });

  it("treats a whitespace-only value as missing", async () => {
    vi.stubEnv("ORDO_API_URL", "   ");

    expect((await GET()).status).toBe(503);
  });

  it("reports both names when both are missing", async () => {
    vi.stubEnv("ORDO_API_URL", "");
    vi.stubEnv("ORDO_API_KEY", "");

    const res = await GET();

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      ready: false,
      missing: ["ORDO_API_URL", "ORDO_API_KEY"],
    });
  });

  it("requires APP_ORIGIN in production, so an unpinned deploy is not ready", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const res = await GET();

    // Unset, the CSRF guard degrades to the request's Host header, which is
    // attacker-controlled behind a proxy. The probe is the only control that
    // can refuse to go live in that state.
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ ready: false, missing: ["APP_ORIGIN"] });
  });

  it("accepts a production container with the origin pinned", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGIN", "https://ordo.example.test");

    expect((await GET()).status).toBe(200);
  });

  it("does not require the pin outside production", async () => {
    // Dev and test callers arrive on http://localhost, and the guard's host
    // fallback is what keeps that working.
    vi.stubEnv("NODE_ENV", "test");

    expect((await GET()).status).toBe(200);
  });

  it("does not depend on optional variables", async () => {
    delete process.env.NEXT_PUBLIC_BOT_URL;

    expect((await GET()).status).toBe(200);
  });
});
