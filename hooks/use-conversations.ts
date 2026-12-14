"use client";

// hooks/use-conversations.ts — the conversation list hook (Task 10).
//
// docs/miniapp-api.md §4:
//   GET  /api/conversations → `200` the caller's conversations, newest-first,
//                             always an array (possibly empty), not paginated.
//   POST /api/conversations → `201` a single conversation meta object.
//
// This is a **client** hook: it calls only the Mini App's own Next.js routes
// (`/api/conversations`), never Ordo directly. It must never import
// `lib/ordo.ts` or `lib/session.ts` — those hold the service key / cookie
// helpers and are server-only (Ruling F5).
//
// Scope (Ruling F2/F3): this hook owns *fetching and creating* the list. It does
// not track which conversation is selected, does not load a conversation's
// history, and does not navigate — Task 11 composes that from `conversations`
// plus `create()`.
//
// Error contract (documented so callers can rely on it):
//   - `error` is the §3 `{ code }` envelope string when a call fails
//     (`bad_session`, `no_balance`, …), or the generic `"error"` when the
//     failure had no envelope (network down, unparsable body).
//   - `refresh()` never throws and resolves once the reload has settled.
//   - `create()` **never throws**: it resolves the new `Conversation` on
//     success, or `null` on any failure (leaving `error` set).

import { useCallback, useEffect, useRef, useState } from "react";
import type { Conversation } from "@/lib/types";

/** Fallback code for a call that never produced a `{ code }` envelope. */
const GENERIC_ERROR = "error";

/** A JSON response, or a non-2xx mapped to its `{ code }` envelope. */
type FetchResult<T> = { ok: true; data: T } | { ok: false; code: string };

/**
 * One browser → Next.js JSON call. A non-2xx body is the §3 `{ code }`
 * envelope; a network failure or unparsable body becomes the generic `error`
 * code so the UI always has something to render. Mirrors the helper in
 * `use-session.ts` (kept local so this hook stays dependency-free).
 */
async function requestJson<T>(
  url: string,
  init?: RequestInit,
): Promise<FetchResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: "include", ...init });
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

export type ConversationCreateResult =
  | { ok: true; conversation: Conversation }
  | { ok: false; code: string };

export type UseConversationsResult = {
  /** The caller's conversations, newest-first as the server returns them. */
  conversations: Conversation[];
  /** True while a list load is in flight (initial mount or `refresh`). */
  loading: boolean;
  /** The §3 error code from the last failed call, if any. */
  error?: string;
  /** Re-fetches `GET /api/conversations`. Never throws. */
  refresh: () => Promise<void>;
  /**
   * `POST /api/conversations`; resolves the created conversation and prepends
   * it to the list, or `null` on failure. Never throws.
   */
  create: () => Promise<Conversation | null>;
  /**
   * The same create, but keeps the §3 error code so a caller can show the
   * reason a send could not start (e.g. `invalid_session`) instead of a generic
   * failure. Never throws.
   */
  createDetailed: () => Promise<ConversationCreateResult>;
};

export function useConversations(): UseConversationsResult {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);

  // Guards setState after unmount, so a slow list/create call cannot warn.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Generation guard for the list: a load that started before a create (or a
  // newer load) must not overwrite the newer list when it resolves late.
  const loadGenRef = useRef(0);

  // The fetch + state write, with no synchronous setState before the first
  // `await` — so it is safe to call from an effect (the React compiler lint
  // forbids cascading renders from synchronous setState in an effect body).
  const load = useCallback(async () => {
    const gen = ++loadGenRef.current;
    const result = await requestJson<Conversation[]>("/api/conversations");
    if (!mountedRef.current) return;
    // A create or a newer load has superseded this response: discard it rather
    // than replacing the optimistic/current list with stale rows.
    if (gen !== loadGenRef.current) return;
    if (result.ok) {
      setConversations(result.data);
      setError(undefined);
    } else {
      // Keep the UI honest: a failed reload shows no stale list.
      setConversations([]);
      setError(result.code);
    }
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    await load();
  }, [load]);

  useEffect(() => {
    // `loading` starts `true`, so the initial fetch needs no synchronous
    // setState here. The local `run` wrapper keeps the setState calls one
    // level away from the effect body (the React compiler lint forbids
    // calling setState directly within an effect).
    async function run() {
      await load();
    }
    void run();
  }, [load]);

  const createDetailed = useCallback(
    async (): Promise<ConversationCreateResult> => {
      const result = await requestJson<Conversation>("/api/conversations", {
        method: "POST",
      });
      if (!mountedRef.current) {
        return { ok: false, code: result.ok ? GENERIC_ERROR : result.code };
      }
      if (!result.ok) {
        setError(result.code);
        return { ok: false, code: result.code };
      }
      // Supersede every list load that began before this row existed, so its
      // stale response cannot drop the new conversation from the sidebar. The
      // next refresh starts a fresh generation and confirms the row.
      loadGenRef.current += 1;
      // Newest-first: the created conversation becomes the head of the list.
      setConversations((prev) => [result.data, ...prev]);
      setLoading(false);
      return { ok: true, conversation: result.data };
    },
    [],
  );

  const create = useCallback(async (): Promise<Conversation | null> => {
    const result = await createDetailed();
    return result.ok ? result.conversation : null;
  }, [createDetailed]);

  return { conversations, loading, error, refresh, create, createDetailed };
}
