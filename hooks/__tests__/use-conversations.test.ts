import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useConversations } from "@/hooks/use-conversations";
import type { Conversation } from "@/lib/types";

// Task 10: `useConversations()` — the client hook that reads and creates
// conversations through the Mini App's own Next.js routes (Ruling F5: the
// browser never calls Ordo directly).
//
// docs/miniapp-api.md §4:
//   GET  /api/conversations → `200` an array of conversation meta objects,
//                              newest-first, possibly empty, not paginated.
//   POST /api/conversations → `201` a single conversation meta object.
//
// The hook's error contract (documented in the hook header): a non-2xx is
// mapped to the §3 `{ code }` envelope string in `error`; `create()` resolves
// the new `Conversation`, or `null` on any failure (never throws). This mirrors
// `apiFetchResult` in `use-session.ts` so the UI always has something to render.

const CONVERSATIONS: Conversation[] = [
  {
    id: "c_new",
    title: "New chat",
    created_at: "2026-10-21T12:00:00",
    updated_at: "2026-10-21T12:00:00",
    message_count: 0,
  },
  {
    id: "c_old",
    title: "Morning notes",
    created_at: "2026-10-20T09:00:00",
    updated_at: "2026-10-20T09:30:00",
    message_count: 4,
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Replaces `global.fetch` with a stub keyed by method+path. Returns the mock so
 * tests can assert how many times each route was hit.
 */
function mockFetch(
  handler: (url: string, init?: RequestInit) => Response,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useConversations", () => {
  it("loads the list on mount", async () => {
    mockFetch((url) => {
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());

    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.conversations).toEqual(CONVERSATIONS);
    expect(result.current.error).toBeUndefined();
  });

  it("re-fetches on refresh and returns an empty list", async () => {
    let body: Conversation[] = CONVERSATIONS;
    const fetchMock = mockFetch((url) => {
      if (url === "/api/conversations") return jsonResponse(body);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.conversations).toHaveLength(2);

    // The server now reports no conversations (e.g. all deleted in the bot).
    body = [];
    await result.current.refresh();

    await waitFor(() => expect(result.current.conversations).toEqual([]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("create posts and returns the new conversation", async () => {
    const created: Conversation = {
      id: "c_9f2a1b",
      title: "New chat",
      created_at: "2026-10-21T12:00:00",
      updated_at: "2026-10-21T12:00:00",
      message_count: 0,
    };
    const fetchMock = mockFetch((url, init) => {
      if (url === "/api/conversations" && init?.method === "POST") {
        return jsonResponse(created, 201);
      }
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));

    const returned = await result.current.create();

    expect(returned).toEqual(created);
    // The new conversation is at the head of the list without a second GET.
    await waitFor(() =>
      expect(result.current.conversations[0]).toEqual(created),
    );
    const posts = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "POST",
    );
    expect(posts).toHaveLength(1);
  });

  it("drops a stale list response that resolves after a create", async () => {
    // M2: a refresh that started before the create must not land afterwards
    // and drop the new conversation from the sidebar.
    const created: Conversation = {
      id: "c_new",
      title: "New chat",
      created_at: "2026-10-21T12:00:00",
      updated_at: "2026-10-21T12:00:00",
      message_count: 0,
    };
    let resolveOldList!: (value: Response) => void;
    const oldList = new Promise<Response>((resolve) => {
      resolveOldList = resolve;
    });
    mockFetch((url, init) => {
      if (url === "/api/conversations" && init?.method === "POST") {
        return jsonResponse(created, 201);
      }
      if (url === "/api/conversations") return oldList as unknown as Response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());

    // The initial list load is still in flight when the user creates a chat.
    expect(result.current.loading).toBe(true);
    const returned = await result.current.create();

    expect(returned).toEqual(created);
    await waitFor(() =>
      expect(result.current.conversations[0]).toEqual(created),
    );

    // The old load now resolves with a list that predates the create.
    await act(async () => {
      resolveOldList(jsonResponse([]));
    });

    expect(result.current.conversations).toEqual([created]);
    expect(result.current.loading).toBe(false);
  });

  it("surfaces the error envelope code and keeps the list empty", async () => {
    mockFetch((url) => {
      if (url === "/api/conversations") {
        return jsonResponse({ code: "bad_session" }, 401);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("bad_session");
    expect(result.current.conversations).toEqual([]);
  });

  it("returns null from create on failure without throwing", async () => {
    mockFetch((url, init) => {
      if (url === "/api/conversations" && init?.method === "POST") {
        return jsonResponse({ code: "no_balance" }, 403);
      }
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.loading).toBe(false));

    const returned = await result.current.create();

    expect(returned).toBeNull();
    await waitFor(() => expect(result.current.error).toBe("no_balance"));
  });

  it("maps a network failure to the generic error code", async () => {
    mockFetch(() => {
      throw new Error("network down");
    });

    const { result } = renderHook(() => useConversations());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("error");
    expect(result.current.conversations).toEqual([]);
  });
});
