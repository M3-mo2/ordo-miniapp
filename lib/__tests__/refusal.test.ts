import { describe, expect, it } from "vitest";
import {
  BLOCKED_COPY,
  bootstrapErrorCopy,
  isBlockedCode,
  isRefusalCode,
  refusalMessage,
} from "@/lib/refusal";
import {
  forbidden,
  invalidSession,
  rateLimited,
  tooManyUploads,
  unsupportedMediaType,
} from "@/lib/route-helpers";
import { API_ERROR_CODES, MINI_APP_REFUSAL_CODES } from "@/lib/types";

// docs/miniapp-api.md §3 "Mini-App-local refusals": the two codes this app's own
// routes answer with instead of Ordo. Every claim the UI makes about them is
// pinned here, because a refusal handled as "try again" is a guaranteed second
// failure and a refusal rendered as a logout is a lie about the session.
describe("Mini App refusal codes", () => {
  it("lists exactly the codes the routes can answer with", async () => {
    const denied = forbidden();
    const wrongType = unsupportedMediaType();

    // The tuple is not a wish list: each member is the literal body of a route
    // response, so a rename on either side breaks this test.
    expect(MINI_APP_REFUSAL_CODES).toEqual([
      (await denied.clone().json()).code,
      (await wrongType.clone().json()).code,
    ]);
    expect(denied.status).toBe(403);
    expect(wrongType.status).toBe(415);
  });

  it("answers every local code a route can return with its own boot copy", async () => {
    const responses = [
      forbidden(),
      unsupportedMediaType(),
      invalidSession(),
      tooManyUploads(),
      rateLimited(7),
    ];
    const generic = bootstrapErrorCopy("error", 400);

    for (const response of responses) {
      const body = (await response.clone().json()) as { code: string };
      const copy = bootstrapErrorCopy(
        body.code,
        response.status,
        Number(response.headers.get("retry-after") ?? 1),
      );
      // A route can answer this code, so the boot screen must not fall through
      // to the generic restart line.
      expect(copy).not.toEqual(generic);
      expect(`${copy.title} ${copy.body}`).not.toMatch(/could not start/i);
    }
  });

  it("borrows no code from Ordo's fifteen-code contract", () => {
    const ordoCodes = API_ERROR_CODES as readonly string[];
    for (const code of MINI_APP_REFUSAL_CODES) {
      // A refusal that was also an Ordo code could not be told apart by code;
      // §3 keeps them disjoint on purpose.
      expect(ordoCodes).not.toContain(code);
      expect(isRefusalCode(code)).toBe(true);
    }
  });

  it("gives every refusal its own line and never 'try again'", () => {
    const generic = bootstrapErrorCopy("bad_initdata", 401);
    for (const code of MINI_APP_REFUSAL_CODES) {
      const message = refusalMessage(code);
      expect(message).not.toBeNull();
      // Retrying is refused by construction, so the copy must not suggest it.
      expect(message).not.toMatch(/try again/i);
      expect(message).not.toMatch(/could not upload/i);
      // Nor may a refusal fall through to the generic restart line.
      expect(bootstrapErrorCopy(code, null)).not.toEqual(generic);
    }
  });

  it("leaves non-refusal codes to the caller's fallback", () => {
    expect(isRefusalCode("bad_session")).toBe(false);
    expect(isRefusalCode("error")).toBe(false);
    expect(isRefusalCode(undefined)).toBe(false);
    expect(isRefusalCode(403)).toBe(false);
    expect(refusalMessage("bad_session")).toBeNull();
  });
});

describe("banned", () => {
  // docs/miniapp-api.md §3: "Show a 'you are blocked' screen. Do not retry."
  // A ban is Ordo's decision, so it is not a Mini App refusal, but it inherits the
  // refusal rule: the retry advice would be a guaranteed second refusal.
  it("renders the blocked screen and never 'try again'", () => {
    const copy = bootstrapErrorCopy("banned", 403);

    expect(copy).toEqual(BLOCKED_COPY);
    expect(copy.title).toMatch(/blocked/i);
    expect(`${copy.title} ${copy.body}`).not.toMatch(/try again/i);
    expect(isBlockedCode("banned")).toBe(true);
    // Not a refusal code: §3 keeps Ordo's contract and this app's own codes apart.
    expect(isRefusalCode("banned")).toBe(false);
    expect(refusalMessage("banned")).toBeNull();
  });
});

describe("bootstrapErrorCopy", () => {
  it("reads the status, not the body: a 413 with no envelope still says too large", () => {
    // The path that matters. A 413 can arrive as a proxy's HTML page, so
    // `exchangeSession` reports the generic `error` code while the status is
    // still 413. Selecting the line on the code alone would show "the app could
    // not start" and invite a retry that cannot work.
    const copy = bootstrapErrorCopy("error", 413);
    expect(copy.title).toBe("That sign-in was too large");
    expect(copy.body).toMatch(/close the mini app and reopen it from telegram/i);
  });

  it("treats a 413 envelope's own code the same way", () => {
    const copy = bootstrapErrorCopy("bad_request", 413);
    expect(copy.title).toBe("That sign-in was too large");
  });

  it("does not relabel a 400 as too large", () => {
    // Same code, different fact: the body was malformed, nothing about size.
    const copy = bootstrapErrorCopy("bad_request", 400);
    expect(copy.title).toBe("Something went wrong");
    expect(copy.body).not.toMatch(/too large/i);
  });

  it("cannot fake a 413 from a missing status", () => {
    expect(bootstrapErrorCopy("bad_request", null)).toEqual(
      bootstrapErrorCopy("bad_request", 400),
    );
    expect(bootstrapErrorCopy("bad_request", undefined)).toEqual(
      bootstrapErrorCopy("bad_request", 400),
    );
  });

  it("does not share the generic heading for a 415", () => {
    // N3: 415 and GENERIC both read "Something went wrong" — the body was the
    // only difference, so a user (and a heading-based test) could not tell a
    // refusal from a crash.
    const copy = bootstrapErrorCopy("unsupported_media_type", 415);
    expect(copy.title).not.toBe(bootstrapErrorCopy("error", 400).title);
    expect(copy.title).toBe("The app sent a bad request");
  });

  it("names a wrong APP_ORIGIN instead of blaming the user", () => {
    const copy = bootstrapErrorCopy("forbidden", 403);
    expect(copy.title).toBe("This app is misconfigured");
    expect(copy.body).toMatch(/not registered/i);
  });
});
