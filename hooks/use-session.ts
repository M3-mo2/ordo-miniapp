"use client";

// useBootstrap — the Mini App's first-open state machine (Task 6; extended by
// Task 11 with `refresh`).
//
// docs/miniapp-api.md §8(a) "First open":
//   1. read `initData` from the Telegram webview; POST /api/session
//   2. GET /api/gate  (subscribed:false → gate screen)
//   3. GET /api/me    (balance_cents <= 0 → balance wall)
//   4. otherwise → ready
//
// This hook is a **client** hook: it calls only the Mini App's own Next.js
// routes (`/api/*`), never Ordo directly. It must never import `lib/ordo.ts`
// or `lib/session.ts` — those hold the service key / cookie helpers and are
// server-only (Ruling F5).
//
// Task 11 adds `refresh()`: the gate screen's "I've joined — continue" and the
// balance wall's "Check again" both re-evaluate the same gate → balance → ready
// ordering without re-reading `initData` (the session cookie is reused). It
// reuses the exact same evaluation as the initial load, so the precedence rules
// live in one place.

import { useCallback, useEffect, useRef, useState } from "react";
import type { Balance, GateState } from "@/lib/types";

export type BootstrapStatus =
  | "loading"
  | "no-telegram"
  | "switch-required"
  | "gate"
  | "no-balance"
  | "ready"
  | "error";

export type BootstrapState = {
  status: BootstrapStatus;
  /** The Telegram user, when the session exchange returned one. */
  user?: unknown;
  /** Wallet balance — present once `GET /api/me` has answered. */
  balance?: Balance;
  /** Subscription gate — present once `GET /api/gate` has answered. */
  gate?: GateState;
  /**
   * Machine-readable error code (docs/miniapp-api.md §3) for the `error`
   * state — e.g. `bad_session`, `bad_initdata`, `banned`, `forbidden`, `error`.
   */
  error?: string;
  /**
   * HTTP status behind `error`, when the failing call got a response.
   *
   * The status is load-bearing for `bad_request`: `400` means the body was
   * malformed, `413` means it was over the cap (a sign-in whose `initData` is
   * over 8 KB), and the two need different advice. See `bootstrapErrorCopy`.
   */
  errorStatus?: number | null;
  /**
   * The 429 `Retry-After` in seconds when the failed call carried one, so the
   * bootstrap screen can name the wait for `rate_limited`/`too_many_uploads`.
   */
  retryAfterSeconds?: number | null;
};

export type UseBootstrapResult = BootstrapState & {
  /**
   * Re-runs the gate → balance → ready evaluation (no new session exchange) and
   * resolves the recomputed state. Never rejects. Used by the gate screen and
   * the balance wall to advance after the user acts in Telegram.
   */
  refresh: () => Promise<BootstrapState>;
  /**
   * Re-posts the pending `initData` with `confirmSwitch: true` after the user
   * approves replacing the existing session. Never rejects.
   */
  confirmSwitch: () => Promise<BootstrapState>;
  /**
   * Keeps the existing session and evaluates it, so cancelling the switch
   * leaves the app usable. Never rejects.
   */
  cancelSwitch: () => Promise<BootstrapState>;
};

/** A JSON response, or a non-2xx mapped to its `{ code }` envelope. */
type FetchResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: string;
      /**
       * HTTP status of the failed response, or `null` when the call never got
       * one (network failure). Always read from `res.status`, never inferred
       * from the body: `400 bad_request` and `413 bad_request` share a code, and
       * a 413 may carry no `{ code }` envelope at all.
       */
      status: number | null;
      /** The 429 `Retry-After` when the refusal named a wait. */
      retryAfterSeconds?: number;
    };

/** Fallback code for a call that never produced an envelope (network/parse). */
const GENERIC_ERROR = "error";

/** The 429 `Retry-After` in seconds, when the response carried a usable one. */
function retryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (raw === null) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

/**
 * How long to wait for the Telegram webview to expose `initData`, and how often
 * to re-check. The `telegram-web-app.js` script can attach `window.Telegram`
 * a moment *after* the first render, so a synchronous read on the first tick
 * wrongly concluded "not inside Telegram" and showed the fallback even in the
 * real webview. Poll briefly, then give up (a genuine plain browser tab).
 */
const INIT_DATA_TIMEOUT_MS = 2000;
const INIT_DATA_POLL_MS = 100;

/**
 * One browser → Next.js JSON call. A non-2xx body is the §3 `{ code }`
 * envelope; a network failure or unparsable body becomes the generic `error`
 * code so the UI always has something to render.
 */
async function fetchJson<T>(url: string): Promise<FetchResult<T>> {
  let res: Response;
  try {
    // `credentials: "include"` sends the session cookie. It is required in the
    // Telegram cross-site iframe (and forwards any future cross-origin call);
    // these are same-origin /api/* URL paths, so the default would also work,
    // but the explicit flag documents the intent.
    res = await fetch(url, { credentials: "include" });
  } catch {
    return { ok: false, code: GENERIC_ERROR, status: null };
  }

  if (res.ok) {
    try {
      return { ok: true, data: (await res.json()) as T };
    } catch {
      return { ok: false, code: GENERIC_ERROR, status: res.status };
    }
  }

  let code = GENERIC_ERROR;
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") code = body.code;
  } catch {
    // No JSON envelope — keep the generic code.
  }
  return {
    ok: false,
    code,
    status: res.status,
    retryAfterSeconds: retryAfterSeconds(res),
  };
}

/**
 * POST /api/session with the raw `initData` (docs/miniapp-api.md §4). The
 * server stores the session token in an httpOnly cookie; only `user` comes
 * back to the browser.
 */
async function exchangeSession(
  initData: string,
  confirmSwitch = false,
): Promise<FetchResult<{ user?: unknown }>> {
  let res: Response;
  try {
    res = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        confirmSwitch ? { initData, confirmSwitch: true } : { initData },
      ),
      credentials: "include",
    });
  } catch {
    return { ok: false, code: GENERIC_ERROR, status: null };
  }

  if (res.ok) {
    try {
      const data = (await res.json()) as { user?: unknown };
      return { ok: true, data };
    } catch {
      return { ok: false, code: GENERIC_ERROR, status: res.status };
    }
  }

  let code = GENERIC_ERROR;
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") code = body.code;
  } catch {
    // Keep the generic code. The status is still real: a 413 whose envelope did
    // not parse is a 413, and the screen must say so.
  }
  return {
    ok: false,
    code,
    status: res.status,
    retryAfterSeconds: retryAfterSeconds(res),
  };
}

/**
 * Matches the app's `--background` token (`app/globals.css`). The Telegram
 * client paints its own header/background chrome with a default (often blue)
 * color; we force it to this true-black so the bar reads as part of the app
 * canvas instead of a foreign strip.
 */
const APP_BACKGROUND = "#000000";

/**
 * Recolors the Telegram client chrome (the header bar plus the area behind the
 * app) to the app's own black. Best-effort: both calls are optional because
 * pre-6.1 clients — and a plain browser tab — do not provide them.
 */
function applyTelegramChrome(webApp: TelegramWebApp | undefined): void {
  if (!webApp) return;
  webApp.setHeaderColor?.(APP_BACKGROUND);
  webApp.setBackgroundColor?.(APP_BACKGROUND);
}

/**
 * Applies the launch-time viewport fixes, right after `ready()`.
 *
 * - `expand()` when the client did not already open the Mini App expanded
 *   (`isExpanded === false/undefined`). On web.telegram.org this is what turns
 *   the partial-height window into the full thread.
 * - `disableVerticalSwipes()` when the client provides it (Bot API 7.7+), so an
 *   upward drag scrolls the conversation instead of minimizing the app on iOS.
 *
 * Every method is optional: a plain browser tab has no `window.Telegram`, and
 * older clients expose only a subset. Deliberately never calls
 * `enableVerticalSwipes` on teardown — that would re-enable the gesture while
 * the Mini App is still open.
 */
function applyTelegramViewport(webApp: TelegramWebApp | undefined): void {
  if (!webApp) return;
  if (webApp.isExpanded !== true) webApp.expand?.();
  webApp.disableVerticalSwipes?.();
}

/**
 * Waits for the Telegram webview to expose `initData`, polling up to
 * `INIT_DATA_TIMEOUT_MS`. Resolves the string once present, or `""` if it never
 * appears (a plain browser tab, or Telegram never attached its script). On
 * success it also calls `WebApp.ready()` — the SDK contract that tells the
 * client the Mini App has finished loading — and best-effort recolors the
 * client chrome to match the app.
 */
export async function waitForInitData(
  timeoutMs = INIT_DATA_TIMEOUT_MS,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const webApp = window.Telegram?.WebApp;
    const initData = webApp?.initData ?? "";
    if (initData) {
      applyTelegramChrome(webApp);
      webApp?.ready?.();
      applyTelegramViewport(webApp);
      return initData;
    }
    if (Date.now() >= deadline) return "";
    await new Promise((resolve) => setTimeout(resolve, INIT_DATA_POLL_MS));
  }
}

export function useBootstrap(): UseBootstrapResult {
  const [state, setState] = useState<BootstrapState>({ status: "loading" });

  // Review Focus 3: at most ONE re-exchange per mount. Any later call that
  // answers `401 bad_session` flips this ref and retries once; a second
  // `bad_session` then falls through to `error` instead of looping forever.
  const reExchangedRef = useRef(false);

  // Guards setState after unmount, and remembers the exchange inputs so
  // `refresh` can re-evaluate without re-reading `initData`.
  const mountedRef = useRef(true);
  const initDataRef = useRef<string | undefined>(undefined);
  const userRef = useRef<unknown>(undefined);
  // The incoming `initData` whose user differs from the live session. It is
  // held (never exchanged) until the user explicitly confirms the switch.
  const pendingSwitchRef = useRef<string | null>(null);
  // After a cancelled switch there is a usable session but no `initData` of our
  // own, so `refresh` must keep evaluating that session instead of exchanging
  // the foreign string again.
  const existingSessionOnlyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const publish = useCallback((next: BootstrapState): BootstrapState => {
    if (mountedRef.current) setState(next);
    return next;
  }, []);

  /**
   * Fetch `/api/me` then `/api/gate`, apply the §8(a) ordering, and retry
   * once through a fresh session exchange if either call reports a dead
   * session. Sequential (not parallel) so a dead cookie is detected and
   * repaired on the first call rather than firing a second doomed request.
   */
  const loadProfile = useCallback(
    async (
      initData: string,
      user: unknown,
      allowExchange = true,
    ): Promise<BootstrapState> => {
      // At most two attempts: the first may detect a dead session and
      // re-exchange (exactly once); the second is final. A bounded loop (rather
      // than recursion) keeps the callback self-contained.
      let currentUser = user;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const me = await fetchJson<Balance>("/api/me");
        const gate = await fetchJson<GateState>("/api/gate");
        const results: Array<FetchResult<unknown>> = [me, gate];

        const deadSession = results.find(
          (r) =>
            !r.ok && (r.code === "bad_session" || r.code === "invalid_session"),
        );
        if (deadSession && allowExchange && !reExchangedRef.current) {
          reExchangedRef.current = true;
          const session = await exchangeSession(initData);
          if (!session.ok) {
            return {
              status: "error",
              error: session.code,
              errorStatus: session.status,
              retryAfterSeconds: session.retryAfterSeconds,
            };
          }
          currentUser = session.data.user;
          continue;
        }

        const failure = results.find((r) => !r.ok);
        if (failure && !failure.ok) {
          return {
            status: "error",
            error: failure.code,
            errorStatus: failure.status,
            retryAfterSeconds: failure.retryAfterSeconds,
          };
        }

        const balance = (me as { ok: true; data: Balance }).data;
        const gateState = (gate as { ok: true; data: GateState }).data;

        // Rule 4 — the subscription gate outranks the balance wall.
        if (gateState.subscribed === false) {
          return { status: "gate", user: currentUser, balance, gate: gateState };
        }
        // Rule 5 — no credit left; the balance wall deep-links back to the bot.
        if (balance.balance_cents <= 0) {
          return {
            status: "no-balance",
            user: currentUser,
            balance,
            gate: gateState,
          };
        }
        return { status: "ready", user: currentUser, balance, gate: gateState };
      }
      // Unreachable: the `reExchangedRef` guard bounds the loop to one retry.
      return { status: "error", error: GENERIC_ERROR, errorStatus: null };
    },
    [],
  );

  const run = useCallback(async (): Promise<BootstrapState> => {
    // Rule 1 — wait briefly for the webview to expose `initData` before
    // concluding we are not inside Telegram (the script can attach late).
    const initData = await waitForInitData();
    if (!initData) {
      return publish({ status: "no-telegram" });
    }

    // Rule 2 — exchange initData for a session cookie. A failure here is
    // final: an oversize sign-in (413 `bad_request`) is *not* retried, because
    // `initData` is Telegram-supplied — `waitForInitData` above only reads it —
    // so a second exchange sends the same string past the same cap and fails
    // identically. The error screen asks the user to reopen the Mini App
    // instead (`bootstrapErrorCopy`), which is the only way to get a fresh one.
    const session = await exchangeSession(initData);
    if (!session.ok) {
      // A different account is already signed in. Do not replace it: hold the
      // incoming string until the user answers the dialog (never auto-confirm).
      if (session.code === "switch_required") {
        pendingSwitchRef.current = initData;
        return publish({ status: "switch-required" });
      }
      return publish({
        status: "error",
        error: session.code,
        errorStatus: session.status,
        retryAfterSeconds: session.retryAfterSeconds,
      });
    }
    pendingSwitchRef.current = null;
    existingSessionOnlyRef.current = false;
    // Only now is this `initData` ours: `refresh` must never re-exchange the
    // pending (foreign) string if the user cancels the switch.
    initDataRef.current = initData;
    userRef.current = session.data.user;

    // Rules 3-6 — gate → balance → ready.
    return publish(await loadProfile(initData, session.data.user));
  }, [loadProfile, publish]);

  useEffect(() => {
    void run();
  }, [run]);

  const refresh = useCallback(async (): Promise<BootstrapState> => {
    const initData = initDataRef.current;
    if (!initData) {
      // A switch was cancelled: evaluate the still-valid existing session and
      // never exchange the foreign `initData` behind the user's back.
      if (existingSessionOnlyRef.current) {
        return publish(await loadProfile("", userRef.current, false));
      }
      // Not yet exchanged (or outside Telegram): fall back to the full run.
      return run();
    }
    return publish(await loadProfile(initData, userRef.current));
  }, [loadProfile, publish, run]);

  const confirmSwitch = useCallback(async (): Promise<BootstrapState> => {
    const initData = pendingSwitchRef.current;
    // No pending exchange (e.g. a double click after the state moved on).
    if (initData === null) return refresh();
    const session = await exchangeSession(initData, true);
    if (!session.ok) {
      pendingSwitchRef.current = null;
      return publish({
        status: "error",
        error: session.code,
        errorStatus: session.status,
        retryAfterSeconds: session.retryAfterSeconds,
      });
    }
    pendingSwitchRef.current = null;
    existingSessionOnlyRef.current = false;
    initDataRef.current = initData;
    userRef.current = session.data.user;
    return publish(await loadProfile(initData, session.data.user));
  }, [loadProfile, publish, refresh]);

  const cancelSwitch = useCallback(async (): Promise<BootstrapState> => {
    // Leave the existing cookie untouched. The server only reached the 409
    // after `/api/me` accepted it, so evaluating it here shows the old account.
    pendingSwitchRef.current = null;
    existingSessionOnlyRef.current = true;
    return publish(
      await loadProfile(initDataRef.current ?? "", userRef.current, false),
    );
  }, [loadProfile, publish]);

  return { ...state, refresh, confirmSwitch, cancelSwitch };
}
