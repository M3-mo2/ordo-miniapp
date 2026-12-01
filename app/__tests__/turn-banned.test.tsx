import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A ban is terminal on both paths.
//
// docs/miniapp-api.md §3: "Show a 'you are blocked' screen. Do not retry."
// Before this test, `banned` was not excluded by the turn-alert filter at
// app/page.tsx:278-282 and had no branch in bootstrapErrorCopy, so a banned user
// got "Something went wrong. Try again." on the error screen and mid-chat alike —
// retry advice for a decision that does not expire on a retry.
//
// The mid-chat path must resolve to the blocked screen itself, not to a line
// above a live composer: the shell returns the blocked screen instead of its
// thread, so there is no control left that could send the refused request again.
// It must not "refresh" either — refresh() re-evaluates /api/me, which does not
// know about the ban and would restore the composer.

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a banned user", () => {
  it("mid-chat: replaces the chat shell with the blocked screen, no 'try again'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    // The first exchange succeeds so the shell renders; every exchange after the
    // banned turn answers 403 banned, which is what refresh() re-evaluates to.
    let exchanges = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : (input as RequestInfo).toString();

        if (url === "/api/session") {
          exchanges += 1;
          return exchanges === 1
            ? jsonResponse({ user: { id: 1 } })
            : jsonResponse({ code: "banned" }, 403);
        }
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
        if (url === "/api/conversations/c_new")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/messages")
          return jsonResponse({ code: "banned" }, 403);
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

    const blocked = await screen.findByTestId("blocked-screen");
    expect(blocked).toHaveTextContent(/you are blocked/i);
    // The shell is gone, and with it the composer: no control left that could
    // re-send the refused request.
    expect(screen.queryByTestId("chat-shell")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();

    // No re-exchange and no re-fetch on a ban: refresh() starts at /api/me, so
    // re-evaluating would answer `ready` and put the composer back. The one
    // successful exchange is the only one.
    await waitFor(() => expect(exchanges).toBe(1));
  });
});
