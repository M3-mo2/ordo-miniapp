// Unit tests for the Cloudflare domain-rotation script.
//
// These exercise only the exported *pure* helpers — no network, no process
// spawn. The script's `main()` is the thin imperative shell that wires them
// together with `fetch`; keeping it thin is what makes these tests possible.
import { describe, it, expect } from "vitest";

import {
  parseArgs,
  buildRecordUpdate,
  requireEnv,
  findRecord,
} from "../rotate-domain.mjs";

describe("parseArgs", () => {
  it("parses the new host argument", () => {
    const result = parseArgs(["node", "rotate-domain.mjs", "new-app.up.railway.app"]);

    expect(result.error).toBeNull();
    expect(result.host).toBe("new-app.up.railway.app");
  });

  it("returns a usage error when the host argument is missing", () => {
    const result = parseArgs(["node", "rotate-domain.mjs"]);

    expect(result.host).toBeNull();
    expect(result.error).toMatch(/usage/i);
  });
});

describe("buildRecordUpdate", () => {
  it("builds the update payload preserving type and proxied", () => {
    const current = {
      id: "rec-1",
      name: "chat",
      type: "CNAME",
      content: "old-app.up.railway.app",
      proxied: true,
      ttl: 1,
    };

    const payload = buildRecordUpdate(current, "new-app.up.railway.app");

    expect(payload).toEqual({
      type: "CNAME",
      name: "chat",
      content: "new-app.up.railway.app",
      proxied: true,
      ttl: 1,
    });
  });
});

describe("requireEnv", () => {
  it("errors clearly when a required env var is missing", () => {
    expect(() => requireEnv({ CF_API_TOKEN: "token" })).toThrow(/CF_ZONE_ID/);
    expect(() => requireEnv({ CF_API_TOKEN: "token" })).toThrow(/CF_RECORD_NAME/);
  });

  it("treats a whitespace-only value as missing", () => {
    const env = {
      CF_API_TOKEN: "   ",
      CF_ZONE_ID: "zone",
      CF_RECORD_NAME: "chat",
    };

    expect(() => requireEnv(env)).toThrow(/CF_API_TOKEN/);
  });

  it("returns the config when every required env var is present", () => {
    const env = {
      CF_API_TOKEN: "token",
      CF_ZONE_ID: "zone",
      CF_RECORD_NAME: "chat",
    };

    expect(requireEnv(env)).toEqual(env);
  });
});

describe("findRecord", () => {
  it("does not find a record with a different name", () => {
    const records = [
      { id: "a", name: "www", type: "CNAME", content: "x.up.railway.app" },
      { id: "b", name: "other", type: "CNAME", content: "y.up.railway.app" },
    ];

    expect(findRecord(records, "chat")).toBeUndefined();
  });

  it("finds the CNAME record named <CF_RECORD_NAME>", () => {
    const records = [
      { id: "a", name: "www", type: "CNAME", content: "x.up.railway.app" },
      { id: "b", name: "chat", type: "CNAME", content: "y.up.railway.app" },
    ];

    expect(findRecord(records, "chat")?.id).toBe("b");
  });

  it("matches a short label against an FQDN record name", () => {
    const records = [
      { id: "a", name: "www.example.com", type: "CNAME", content: "x.up.railway.app" },
      { id: "b", name: "chat.example.com", type: "CNAME", content: "y.up.railway.app" },
    ];

    expect(findRecord(records, "chat")?.id).toBe("b");
  });

  it("matches an FQDN input directly", () => {
    const records = [
      { id: "a", name: "www.example.com", type: "CNAME", content: "x.up.railway.app" },
      { id: "b", name: "chat.example.com", type: "CNAME", content: "y.up.railway.app" },
    ];

    expect(findRecord(records, "chat.example.com")?.id).toBe("b");
  });

  it("ignores a same-name record of a different type", () => {
    const records = [
      { id: "a", name: "chat.example.com", type: "TXT", content: "verify=abc" },
      { id: "b", name: "chat.example.com", type: "CNAME", content: "y.up.railway.app" },
    ];

    expect(findRecord(records, "chat")?.id).toBe("b");
  });

  it("does not select a same-name record when only a non-CNAME exists", () => {
    const records = [
      { id: "a", name: "chat.example.com", type: "TXT", content: "verify=abc" },
    ];

    expect(findRecord(records, "chat")).toBeUndefined();
  });
});
