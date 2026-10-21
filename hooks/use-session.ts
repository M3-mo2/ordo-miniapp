"use client";

// useBootstrap — the Mini App's first-open state machine (Task 6).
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

import { useEffect, useRef, useState } from "react";
import type { Balance, GateState } from "@/lib/types";

export type BootstrapStatus =
  | "loading"
  | "no-telegram"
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
   * state — e.g. `bad_session`, `bad_initdata`, `banned`, `error`.
   */
  error?: string;
};

/** A JSON response, or a non-2xx mapped to its `{ code }` envelope. */
type FetchResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string };

/** Fallback code for a call that never produced an envelope (network/parse). */
const GENERIC_ERROR = "error";

/**
 * One browser → Next.js JSON call. A non-2xx body is the §3 `{ code }`
 * envelope; a network failure or unparsable body becomes the generic `error`
 * code so the UI always has something to render.
 */
async function fetchJson<T>(url: string): Promise<FetchResult<T>> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    return { ok: false, code: GENERIC_ERROR };
  }

  if (res.ok) {
    try {
      return { ok: true, data: (await res.json()) as T };
    } catch {
      return { ok: false, code: GENERIC_ERROR };
    }
  }

  let code = GENERIC_ERROR;
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") code = body.code;
  } catch {
    // No JSON envelope — keep the generic code.
  }
  return { ok: false, code };
}

/**
 * POST /api/session with the raw `initData` (docs/miniapp-api.md §4). The
 * server stores the session token in an httpOnly cookie; only `user` comes
 * back to the browser.
 */
async function exchangeSession(
  initData: string,
): Promise<FetchResult<{ user?: unknown }>> {
  let res: Response;
  try {
    res = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ initData }),
    });
  } catch {
    return { ok: false, code: GENERIC_ERROR };
  }

  if (res.ok) {
    try {
      const data = (await res.json()) as { user?: unknown };
      return { ok: true, data };
    } catch {
      return { ok: false, code: GENERIC_ERROR };
    }
  }

  let code = GENERIC_ERROR;
  try {
    const body = (await res.json()) as { code?: unknown };
    if (typeof body?.code === "string") code = body.code;
  } catch {
    // Keep the generic code.
  }
  return { ok: false, code };
}

export function useBootstrap(): BootstrapState {
  const [state, setState] = useState<BootstrapState>({ status: "loading" });

  // Review Focus 3: at most ONE re-exchange per mount. Any later call that
  // answers `401 bad_session` flips this ref and retries once; a second
  // `bad_session` then falls through to `error` instead of looping forever.
  const reExchangedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const publish = (next: BootstrapState) => {
      if (!cancelled) setState(next);
    };

    /**
     * Fetch `/api/me` then `/api/gate`, apply the §8(a) ordering, and retry
     * once through a fresh session exchange if either call reports a dead
     * session. Sequential (not parallel) so a dead cookie is detected and
     * repaired on the first call rather than firing a second doomed request.
     */
    async function loadProfile(
      initData: string,
      user: unknown,
    ): Promise<BootstrapState> {
      const me = await fetchJson<Balance>("/api/me");
      const gate = await fetchJson<GateState>("/api/gate");
      const results: Array<FetchResult<unknown>> = [me, gate];

      const deadSession = results.find(
        (r) => !r.ok && r.code === "bad_session",
      );
      if (deadSession && !reExchangedRef.current) {
        reExchangedRef.current = true;
        const session = await exchangeSession(initData);
        if (!session.ok) return { status: "error", error: session.code };
        return loadProfile(initData, session.data.user);
      }

      const failure = results.find((r) => !r.ok);
      if (failure && !failure.ok) {
        return { status: "error", error: failure.code };
      }

      const balance = (me as { ok: true; data: Balance }).data;
      const gateState = (gate as { ok: true; data: GateState }).data;

      // Rule 4 — the subscription gate outranks the balance wall.
      if (gateState.subscribed === false) {
        return { status: "gate", user, balance, gate: gateState };
      }
      // Rule 5 — no credit left; the balance wall deep-links back to the bot.
      if (balance.balance_cents <= 0) {
        return { status: "no-balance", user, balance, gate: gateState };
      }
      return { status: "ready", user, balance, gate: gateState };
    }

    async function run() {
      // Rule 1 — no initData means we are not inside Telegram.
      const initData = window.Telegram?.WebApp?.initData;
      if (!initData) {
        publish({ status: "no-telegram" });
        return;
      }

      // Rule 2 — exchange initData for a session cookie.
      const session = await exchangeSession(initData);
      if (!session.ok) {
        publish({ status: "error", error: session.code });
        return;
      }

      // Rules 3-6 — gate → balance → ready.
      publish(await loadProfile(initData, session.data.user));
    }

    void run();

    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
