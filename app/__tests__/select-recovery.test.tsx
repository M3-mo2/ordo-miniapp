import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// N10: a refusal on a *history load* or an *upload* used to be swallowed.
//
// docs/miniapp-api.md §3 makes `banned` visible on every user-scoped request;
// the same section says `bad_session` means "re-exchange via POST /api/session,
// then retry once", and §8(b) routes `not_found` to "refresh the conversation
// list". The send path did all of that. The history and upload paths read the
// code only for `banned` and then returned — a silent empty thread behind a
// live composer (reachable from session expiry alone, no stop involved), and a
// "try again" toast that could not succeed against a dead cookie.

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

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as RequestInfo).toString();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a conversation selected with a dead session", () => {
  it("re-exchanges once, then the same conversation loads", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const calls: string[] = [];
    let meCalls = 0;
    let oldHistoryCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        calls.push(url);

        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me") {
          meCalls += 1;
          // #2 is the refresh the refusal triggers: the cookie is dead, so the
          // bootstrap re-exchanges and #3 is the reload after it.
          return meCalls === 2
            ? jsonResponse({ code: "bad_session" }, 401)
            : jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        }
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST")
          return jsonResponse(CONVERSATIONS[0], 201);
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old") {
          oldHistoryCalls += 1;
          if (oldHistoryCalls === 1)
            return jsonResponse({ code: "bad_session" }, 401);
          return jsonResponse({
            meta: CONVERSATIONS[1],
            messages: [
              {
                id: "m1",
                role: "user",
                content: "morning from the old thread",
              },
            ],
          });
        }
        if (url === "/api/conversations/c_new")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    // The refusal ran the same recovery a send gets: one re-exchange and the
    // reload that follows it.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/session")).toHaveLength(2),
    );
    await waitFor(() => expect(meCalls).toBe(3));

    // Not a dead end: the shell is live and the very same conversation now
    // answers with its history (retry once, docs §3).
    const shell = await screen.findByTestId("chat-shell");
    expect(shell).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rowsAgain = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rowsAgain[1]);
    expect(
      await screen.findByText(/morning from the old thread/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("blocked-screen")).not.toBeInTheDocument();
  });
});

describe("a conversation selected with a stale id", () => {
  it("drops the id and refreshes the list, so the next send starts fresh", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const calls: string[] = [];
    let conversationListCalls = 0;
    let createCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        calls.push(url);

        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST") {
          createCalls += 1;
          return jsonResponse(CONVERSATIONS[0], 201);
        }
        if (url === "/api/conversations") {
          conversationListCalls += 1;
          return jsonResponse(CONVERSATIONS);
        }
        if (url === "/api/conversations/c_old")
          return jsonResponse({ code: "not_found" }, 404);
        if (url.startsWith("/api/conversations/c_old/"))
          throw new Error("the dropped id must never be used again");
        if (url === "/api/conversations/c_new")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    // §8(b): the stale id is dropped and the list is refreshed.
    await waitFor(() => expect(conversationListCalls).toBeGreaterThanOrEqual(2));
    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("blocked-screen")).not.toBeInTheDocument();
    expect(screen.queryByText(/stop/i)).not.toBeInTheDocument();

    // And it is not a dead end: the dropped id is gone (nothing was created to
    // replace it yet), the composer is live, and the next send starts a new
    // conversation instead of retrying the id that no longer exists.
    expect(createCalls).toBe(0);
    expect(screen.getByRole("textbox")).toBeEnabled();
  });
});

describe("an upload refused with a dead session", () => {
  it("re-exchanges instead of only telling the user to try again", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const calls: string[] = [];
    let meCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        calls.push(url);

        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me") {
          meCalls += 1;
          return meCalls === 2
            ? jsonResponse({ code: "bad_session" }, 401)
            : jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        }
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST")
          return jsonResponse(CONVERSATIONS[0], 201);
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
        if (url === "/api/conversations/c_new")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/uploads")
          return jsonResponse({ code: "bad_session" }, 401);
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    const input = screen.getByTestId("file-input") as HTMLInputElement;
    await user.upload(
      input,
      new File(["hello"], "notes.txt", { type: "text/plain" }),
    );

    // §6 lists bad_session among the upload route's errors: it is a session
    // problem, so the shell re-exchanges rather than leaving a dead cookie.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/session")).toHaveLength(2),
    );
    await waitFor(() => expect(meCalls).toBe(3));
    expect(screen.getByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("blocked-screen")).not.toBeInTheDocument();
    // Nothing claims the file is bad, and no retry is promised.
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
  });
});
