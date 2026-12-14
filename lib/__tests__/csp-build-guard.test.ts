import { describe, expect, it } from "vitest";
import {
  assertProductionCspHashes,
  cspHasScriptHashes,
  cspHeaderFromManifest,
} from "@/lib/csp-build-guard";

// D12: a bare `next build` (no npm `postbuild`) leaves `script-src 'self'` with
// no hashes; every boot script is blocked and the body is blank. The production
// start guard must refuse that artifact instead of serving it.

function manifest(csp: string) {
  return JSON.stringify({
    headers: [
      {
        source: "/(.*)",
        headers: [{ key: "Content-Security-Policy", value: csp }],
      },
    ],
  });
}

const HASHED = manifest(
  "script-src 'self' 'sha256-q7BF5F3VkDj4I2EE0QQRQczWH3fiIA+7x9/w1+TacoA='",
);
const UNSAFE = manifest("script-src 'self'");

function options(contents: Record<string, string>, env = "production") {
  return {
    cwd: "/srv/app",
    entry: "/srv/app/app/server.js",
    env: { NODE_ENV: env } as NodeJS.ProcessEnv,
    exists: (path: string) => path in contents,
    read: (path: string) => contents[path],
  };
}

describe("cspHasScriptHashes", () => {
  it("recognises a hash only in the script-src directive", () => {
    expect(cspHasScriptHashes(UNSAFE)).toBe(false);
    expect(cspHasScriptHashes("script-src 'self' 'sha256-abc='")).toBe(true);
    // A hash in a different directive must not satisfy script-src.
    expect(cspHasScriptHashes("style-src 'sha256-abc='; script-src 'self'")).toBe(
      false,
    );
  });
});

describe("assertProductionCspHashes", () => {
  it("fails a production server whose manifest has no script hashes", () => {
    expect(() =>
      assertProductionCspHashes(
        options({ "/srv/app/.next/routes-manifest.json": UNSAFE }),
      ),
    ).toThrow(/run `npm run build`/);
  });

  it("accepts the hashed manifest postbuild writes", () => {
    expect(() =>
      assertProductionCspHashes(
        options({ "/srv/app/.next/routes-manifest.json": HASHED }),
      ),
    ).not.toThrow();
  });

  it("fails production when no routes manifest is readable", () => {
    expect(() => assertProductionCspHashes(options({}))).toThrow(
      /no routes manifest/i,
    );
  });

  it("stays out of the way in development and during the build phase", () => {
    expect(() =>
      assertProductionCspHashes(
        options({ "/srv/app/.next/routes-manifest.json": UNSAFE }, "development"),
      ),
    ).not.toThrow();

    expect(() =>
      assertProductionCspHashes({
        ...options({ "/srv/app/.next/routes-manifest.json": UNSAFE }),
        env: {
          NODE_ENV: "production",
          NEXT_PHASE: "phase-production-build",
        } as NodeJS.ProcessEnv,
      }),
    ).not.toThrow();
  });

  it("reads the standalone manifest next to the launched server entry", () => {
    const path = "/srv/app/app/.next/routes-manifest.json";
    expect(() =>
      assertProductionCspHashes(options({ [path]: HASHED })),
    ).not.toThrow();
  });
});

describe("cspHeaderFromManifest", () => {
  it("returns null for shapes it cannot trust", () => {
    expect(cspHeaderFromManifest(null)).toBeNull();
    expect(cspHeaderFromManifest({})).toBeNull();
    expect(
      cspHeaderFromManifest({
        headers: [{ source: "/other", headers: [] }],
      }),
    ).toBeNull();
  });
});
