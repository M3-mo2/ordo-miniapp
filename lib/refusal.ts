"use client";

// lib/refusal.ts — the one place this app writes user-facing copy for a
// refusal (docs/miniapp-api.md §3 "Mini-App-local refusals").
//
// Two §3 codes come from this app's own routes rather than from Ordo:
//   - `forbidden` (403): the proxy could not prove same-origin, so the request
//     never reached Ordo. A client that sees it is on a page served from
//     another origin, or the deployment's `APP_ORIGIN` is wrong.
//   - `unsupported_media_type` (415): the body's `Content-Type` was wrong and
//     the route refused it before parsing.
//
// Both are **refusals**, not failures: the same request is refused again, and
// neither clears the session cookie (a refusal is not a logout). So no screen
// may answer them with "try again" — that is a guaranteed second failure — and
// the generic "something went wrong" line hides the one fact the user can act
// on: the app is misconfigured, or the sign-in was too large to send.
//
// Client module (Ruling F5): never imports `lib/ordo.ts` or `lib/session.ts`.

import { MINI_APP_REFUSAL_CODES, type MiniAppRefusalCode } from "@/lib/types";

/** A screen's copy: a heading and one sentence the user can act on. */
export type ErrorCopy = {
  title: string;
  body: string;
};

const GENERIC: ErrorCopy = {
  title: "Something went wrong",
  body: "The app could not start. Reopen it from Telegram and try again.",
};

/**
 * `banned` (403) is Ordo's decision about the person, not this app's refusal, so
 * it is absent from `MINI_APP_REFUSAL_CODES` — but it obeys the same rule: no
 * screen may answer it with "try again", because a decision does not expire on a
 * retry. docs/miniapp-api.md §3 asks for a "you are blocked" screen; this is its
 * copy, and it is the only place either screen gets it.
 */
export const BLOCKED_COPY: ErrorCopy = {
  title: "You are blocked",
  body: "This account's access to the bot was removed. Retrying will not help \u2014 contact the bot's operator.",
};

/** `banned`, narrowed from an arbitrary `{ code }` string. */
export function isBlockedCode(code: unknown): code is "banned" {
  return code === "banned";
}

/** Narrows an arbitrary `{ code }` string to a Mini App refusal code. */
export function isRefusalCode(code: unknown): code is MiniAppRefusalCode {
  return (
    typeof code === "string" &&
    (MINI_APP_REFUSAL_CODES as readonly string[]).includes(code)
  );
}

/**
 * One line for a refusal, suitable for a toast. `null` when the code is not a
 * Mini App refusal, so the caller keeps whatever fallback it already has.
 */
export function refusalMessage(code: unknown): string | null {
  if (!isRefusalCode(code)) return null;
  switch (code) {
    case "forbidden":
      return "This app is misconfigured — the request was refused before it was sent. Reopen it from Telegram.";
    case "unsupported_media_type":
      return "The app sent a request it could not complete. Close it and reopen it from Telegram.";
  }
}

/**
 * The bootstrap error screen's copy.
 *
 * `status` is checked **first**, and must be the HTTP status of the response
 * (read from `res.status`, never inferred from the body): a 413 can arrive with
 * a body that is not the `{ code }` envelope, in which case the code reads
 * `error` — yet the size is still the fact the user can act on. For a sign-in
 * the payload is Telegram-supplied `initData`, which cannot be shrunk, so the
 * only recovery is to reopen the Mini App and let Telegram issue a fresh one.
 *
 * Every refusal code gets its own line. A code that fell through to `GENERIC`
 * would tell a user to retry a request that is refused by construction.
 */
export function bootstrapErrorCopy(
  code?: string | null,
  status?: number | null,
  retryAfterSeconds?: number | null,
): ErrorCopy {
  const wait =
    retryAfterSeconds != null && Number.isFinite(retryAfterSeconds)
      ? Math.max(1, Math.ceil(retryAfterSeconds))
      : null;
  if (status === 413) {
    return {
      title: "That sign-in was too large",
      body: "Close the Mini App and reopen it from Telegram.",
    };
  }
  // A ban is terminated, not transient: the §3 row says show the blocked screen
  // and do not retry, and the status is 403 whether it arrives at the exchange or
  // on a later request.
  if (isBlockedCode(code)) return BLOCKED_COPY;
  // The three documented local 429/401 codes are not *refusals* (a retry after
  // the cooldown can succeed), but they still need a boot line: the generic
  // "something went wrong" would hide the one action the user has.
  if (code === "invalid_session") {
    return {
      title: "Your session expired",
      body: "Close the Mini App and reopen it from Telegram to start a new session.",
    };
  }
  if (code === "too_many_uploads" || code === "rate_limited") {
    const body =
      wait === null
        ? "Wait a moment and reopen it from Telegram."
        : `Wait ${wait} second${wait === 1 ? "" : "s"} and reopen it from Telegram.`;
    return {
      title:
        code === "rate_limited"
          ? "Too many requests"
          : "Too many uploads at once",
      body,
    };
  }
  if (isRefusalCode(code)) {
    return code === "forbidden"
      ? {
          title: "This app is misconfigured",
          body: "It is being opened from an address that is not registered for it. Reopen it from Telegram; if this keeps happening, tell the bot's operator.",
        }
      : {
          title: "The app sent a bad request",
          body: "It could not complete the request. Close it and reopen it from Telegram.",
        };
  }
  return GENERIC;
}
