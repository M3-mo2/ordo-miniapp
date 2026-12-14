import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// Review test gap 3: a live send answered `401 bad_session` must run the same
// one-shot recovery as bootstrap, history-select and stop.
//
// docs/miniapp-api.md 3 makes `bad_session` the one recoverable code: the
// client re-exchanges via `POST /api/session`, then retries once. Before this
// test only the other paths proved it; a send was covered only for the
// non-session errors (`no_balance`, `busy`, `banned`, `not_found`). A dead
// cookie on the send path is the common expiry case, so pin it end to end.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as RequestInfo).toString();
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a send answered with a stale session refusal", () => {
  it("re-exchanges once and keeps the shell instead of dead-ending", async () => {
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
          // The first profile load succeeds; the refresh after the failed send
          // sees the same dead cookie (a second `bad_session`), so the recovery
          // re-exchanges and the third call succeeds.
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
        if (url === "/api/conversations/c_old/messages")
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

    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    // The send ran, then the one re-exchange, then exactly one automatic retry.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/session")).toHaveLength(2),
    );
    await waitFor(() =>
      expect(
        calls.filter((u) => u === "/api/conversations/c_old/messages"),
      ).toHaveLength(2),
    );
    await waitFor(() => expect(meCalls).toBe(3));

    // Still a live shell: not a bootstrap error. The second 401 is no longer
    // swallowed — it is one banner with an explicit retry, and no third silent
    // attempt.
    expect(screen.getByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByTestId("bootstrap-error")).not.toBeInTheDocument();
    expect(await screen.findByText("Your session expired")).toBeVisible();
    expect(screen.getByTestId("turn-retry")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      calls.filter((u) => u === "/api/conversations/c_old/messages"),
    ).toHaveLength(2);
  });
});
