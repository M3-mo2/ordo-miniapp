import { describe, expect, it } from "vitest";
import {
  TURN_ERROR_CODES,
  turnErrorCopy,
  type TurnErrorCode,
} from "@/lib/turn-errors";

// The single table the failure strip renders. Every listed code must have copy
// and the retry flag the product decided on; anything else must fall back to
// the generic, retryable entry.
const EXPECTED: Record<
  TurnErrorCode,
  { title: string; body: string; retryable: boolean }
> = {
  busy: {
    title: "A reply is already in progress",
    body: "Ordo is still answering the previous message. Try again when it finishes.",
    retryable: true,
  },
  llm_timeout: {
    title: "The model took too long",
    body: "It stopped before finishing. Your message is still here \u2014 try again.",
    retryable: true,
  },
  llm_unavailable: {
    title: "The model is unreachable",
    body: "The provider did not answer. Try again in a moment.",
    retryable: true,
  },
  llm_rate_limited: {
    title: "Too many requests",
    body: "The provider is throttling right now. Try again in a few seconds.",
    retryable: true,
  },
  ai_unavailable: {
    title: "The model is unreachable",
    body: "The provider did not answer. Try again in a moment.",
    retryable: true,
  },
  context_too_long: {
    title: "This chat is too long",
    body: "Start a new chat to keep going.",
    retryable: false,
  },
  llm_misconfigured: {
    title: "The assistant is misconfigured",
    body: "Retrying will not help \u2014 the operator needs to fix it.",
    retryable: false,
  },
  stream_lost: {
    title: "Connection lost",
    body: "The reply stopped arriving. Your message is still here \u2014 try again.",
    retryable: true,
  },
  rate_limited: {
    title: "Slow down",
    body: "Too many requests right now. Try again in a few seconds.",
    retryable: true,
  },
  bad_session: {
    title: "Your session expired",
    body: "We couldn't renew it automatically. Your message is still here \u2014 try again.",
    retryable: true,
  },
  invalid_session: {
    title: "Your session expired",
    body: "We couldn't renew it automatically. Your message is still here \u2014 try again.",
    retryable: true,
  },
  error: {
    title: "Something went wrong",
    body: "The reply did not finish. Your message is still here \u2014 try again.",
    retryable: true,
  },
};

describe("turnErrorCopy", () => {
  it.each(TURN_ERROR_CODES)("returns the table copy for %s", (code) => {
    expect(turnErrorCopy(code)).toEqual(EXPECTED[code]);
  });

  it("flags retryable and non-retryable codes exactly as the table does", () => {
    const retryable = TURN_ERROR_CODES.filter(
      (code) => turnErrorCopy(code).retryable,
    );
    expect(retryable).toEqual([
      "busy",
      "llm_timeout",
      "llm_unavailable",
      "llm_rate_limited",
      "ai_unavailable",
      "stream_lost",
      "rate_limited",
      "bad_session",
      "invalid_session",
      "error",
    ]);
  });

  it("fills a rate_limited wait from Retry-After", () => {
    expect(turnErrorCopy("rate_limited", 7)).toEqual({
      title: "Slow down",
      body: "Wait 7 seconds before trying again.",
      retryable: true,
    });
    // Without a header the honest cooldown copy remains.
    expect(turnErrorCopy("rate_limited").body).toBe(
      "Too many requests right now. Try again in a few seconds.",
    );
  });

  it("yields the generic retryable entry for an unknown code", () => {
    expect(turnErrorCopy("not_a_turn_error")).toEqual(EXPECTED.error);
    expect(turnErrorCopy(undefined)).toEqual(EXPECTED.error);
    expect(turnErrorCopy("not_a_turn_error").retryable).toBe(true);
  });
});
