"use client";

// lib/turn-errors.ts — the one place this app maps a failed turn to what the
// user can do. Three rules live here so no screen can invent its own copy:
//
//   1. One table maps every turn failure code to a title, a body and whether a
//      retry can help. A code outside the table (including the generic `error`)
//      falls back to the same generic entry, which is retryable.
//   2. The copy is short and blameless: no exclamation marks, and it never
//      hides whether trying again is worth the user's time.
//   3. The screen renders this table verbatim; it does not branch on codes.
//
// Client module (Ruling F5): never imports `lib/ordo.ts` or `lib/session.ts`.

import { MAX_UPLOADS_PER_IDENTITY } from "@/lib/limits";

/** The copy for one terminal turn failure, plus whether a retry can help. */
export type TurnErrorCopy = {
  title: string;
  body: string;
  retryable: boolean;
};

/**
 * Every failure code with its own row. `error` is both a real wire code and the
 * fallback for an unknown one, so it is included here rather than kept aside.
 */
export const TURN_ERROR_CODES = [
  "busy",
  "llm_timeout",
  "llm_unavailable",
  "llm_rate_limited",
  "ai_unavailable",
  "context_too_long",
  "llm_misconfigured",
  "stream_lost",
  "rate_limited",
  "bad_session",
  "invalid_session",
  "error",
] as const;

export type TurnErrorCode = (typeof TURN_ERROR_CODES)[number];

/** One row reused by codes that mean the same thing to the user. */
const MODEL_UNREACHABLE: TurnErrorCopy = {
  title: "The model is unreachable",
  body: "The provider did not answer. Try again in a moment.",
  retryable: true,
};

const SESSION_EXPIRED: TurnErrorCopy = {
  title: "Your session expired",
  body: "We couldn't renew it automatically. Your message is still here \u2014 try again.",
  retryable: true,
};

const TURN_ERROR_COPY: Record<TurnErrorCode, TurnErrorCopy> = {
  busy: {
    // §3 `busy`: a transient, expected state — another turn is still running.
    // A retry can help, but only after that turn finishes, so a hammered
    // "Try again" is a second 409; the page briefly disables the button.
    title: "A reply is already in progress",
    body: "Ordo is still answering the previous message. Try again when it finishes.",
    retryable: true,
  },
  llm_timeout: {
    title: "The model took too long",
    body: "It stopped before finishing. Your message is still here \u2014 try again.",
    retryable: true,
  },
  llm_unavailable: MODEL_UNREACHABLE,
  llm_rate_limited: {
    title: "Too many requests",
    body: "The provider is throttling right now. Try again in a few seconds.",
    retryable: true,
  },
  ai_unavailable: MODEL_UNREACHABLE,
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
    // The wait is filled from the 429's `Retry-After`; without one the honest
    // fallback still tells the user this is a cooldown, not a broken turn.
    title: "Slow down",
    body: "Too many requests right now. Try again in a few seconds.",
    retryable: true,
  },
  bad_session: SESSION_EXPIRED,
  invalid_session: SESSION_EXPIRED,
  error: {
    title: "Something went wrong",
    body: "The reply did not finish. Your message is still here \u2014 try again.",
    retryable: true,
  },
};

/**
 * The copy for a terminal turn failure. An unknown code (or no code) gets the
 * generic entry, which is retryable because an unexplained failure usually is.
 */
export function turnErrorCopy(
  code: string | undefined,
  retryAfterSeconds?: number | null,
): TurnErrorCopy {
  if (code && Object.prototype.hasOwnProperty.call(TURN_ERROR_COPY, code)) {
    if (code === "rate_limited") {
      const wait = Math.max(1, Math.ceil(retryAfterSeconds ?? 0));
      if (retryAfterSeconds != null && Number.isFinite(wait)) {
        return {
          ...TURN_ERROR_COPY.rate_limited,
          body: `Wait ${wait} second${wait === 1 ? "" : "s"} before trying again.`,
        };
      }
    }
    return TURN_ERROR_COPY[code as TurnErrorCode];
  }
  return TURN_ERROR_COPY.error;
}

/** The one sentence for a stream that is quiet but still running. */
export const STILL_WORKING_COPY =
  "Still working on the server. The answer will appear here.";

/**
 * The one sentence for an upload refused by either upload budget. The count
 * comes from the shared limit, not a literal in the copy; the wait comes from
 * the 429's `Retry-After`.
 */
export function tooManyUploadsCopy(
  retryAfterSeconds?: number | null,
): string {
  const wait = Math.max(1, Math.ceil(retryAfterSeconds ?? 0));
  return `Too many uploads at once — only ${MAX_UPLOADS_PER_IDENTITY} can run. Wait ${wait} second${wait === 1 ? "" : "s"} and try again.`;
}
