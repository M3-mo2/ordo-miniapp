import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// Task 11 (Rulings F2/F3): the `ready` chat shell wiring in `app/page.tsx`.
//
// `app/__tests__/bootstrap.test.tsx` proves the shell *renders*; this test
// proves the two behaviors Ruling F3 assigns to Task 11:
//   - selecting a conversation loads its history into the thread
//     (`GET /api/conversations/{cid}` → `detail.messages`),
//   - "+ new" creates a conversation (`POST /api/conversations`) and switches
//     to its empty thread.
//
// Everything goes through the Mini App's own routes (Ruling F5).

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

const CONVERSATIONS: Conversation[] = [
  {
    id: "c_new",
    title: "New chat",
    created_at: "2026-10-21T12:00:00Z",
    updated_at: "2026-10-21T12:00:00Z",
    message_count: 0,
  },
  {
    id: "c_old",
    title: "Morning notes",
    created_at: "2026-10-20T09:00:00Z",
    updated_at: "2026-10-20T09:30:00Z",
    message_count: 2,
  },
];

/** Routes the ready-state fetches; `extra` handles conversation-specific calls. */
function mockReadyFetch(
  extra: (url: string, init?: RequestInit) => Response | undefined,
) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as RequestInfo).toString();
    const handled = extra(url, init);
    if (handled) return handled;
    if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
    if (url === "/api/me")
      return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
    if (url === "/api/gate") return jsonResponse({ subscribed: true, channels: [] });
    if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("ready chat shell", () => {
  it("renders the top bar, thread and composer", async () => {
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch(() => undefined);

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByTestId("top-bar")).toHaveTextContent("$2.50");
    expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
    expect(screen.getByTestId("composer")).toBeInTheDocument();
  });

  it("loads a conversation's history when it is selected", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({
          meta: CONVERSATIONS[1],
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
          ],
        });
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Open the sidebar and select the older conversation.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]); // newest-first: rows[1] is c_old

    expect(await screen.findByTestId("message-user")).toHaveTextContent("hi");
    expect(screen.getByTestId("message-assistant")).toHaveTextContent("hello");
    // The title updates to the selected conversation.
    expect(screen.getByTestId("top-bar")).toHaveTextContent("Morning notes");
  });

  it("creates a conversation and switches to an empty thread on new chat", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    const created: Conversation = {
      id: "c_fresh",
      title: "New chat",
      created_at: "2026-10-21T13:00:00Z",
      updated_at: "2026-10-21T13:00:00Z",
      message_count: 0,
    };
    const fetchMock = mockReadyFetch((url, init) => {
      if (url === "/api/conversations" && init?.method === "POST") {
        return jsonResponse(created, 201);
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /new chat/i }));

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST",
      );
      expect(posts.length).toBeGreaterThanOrEqual(1);
    });
    // No messages in the fresh thread.
    expect(screen.queryByTestId("message-user")).not.toBeInTheDocument();
  });
});
