import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A refusal mid-chat must read as a refusal.
//
// `forbidden` (403) comes from this app's own proxy: the request never reached
// Ordo because the page could not prove same-origin. lib/refusal.ts:18-20 states
// the rule — no screen may answer a refusal with "try again", because the same
// request is refused again by construction. The bootstrap error screen honours
// it (app/__tests__/bootstrap-refusal.test.tsx); the mid-chat turn alert did
// not: `forbidden` was not excluded by the filter at app/page.tsx:278-282 and
// fell through to "Something went wrong. Try again."
//
// Unreachable in practice today — a wrong APP_ORIGIN fails the bootstrap
// exchange first — but it is one guard away from being reachable, and it is the
// app contradicting its own copy rule. The assertion is the copy the user sees.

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
    if (url === "/api/conversations/c_old")
      return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
    if (url === "/api/conversations/c_new")
      return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

/** Selects a conversation by its sidebar row index (newest-first). */
async function selectConversation(
  user: ReturnType<typeof userEvent.setup>,
  index: number,
) {
  await user.click(screen.getByRole("button", { name: /conversations/i }));
  const rows = await screen.findAllByTestId("sidebar-conversation");
  await user.click(rows[index]);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a mid-chat refusal", () => {
  it("answers a 403 forbidden with the refusal line, never 'try again'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old/messages")
        return jsonResponse({ code: "forbidden" }, 403);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");
    await selectConversation(user, 1);

    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    await waitFor(() =>
      expect(screen.getByText(/misconfigured/i)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
  });

  it("still offers a retry for a failure that retrying can fix", async () => {
    // The contrast case: `busy` is a real, retryable failure, not a refusal, so
    // it keeps the retry action — with its own truthful copy (§3: "a response
    // is already in progress"), not the generic "something went wrong".
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old/messages")
        return jsonResponse({ code: "busy" }, 409);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");
    await selectConversation(user, 1);

    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    await waitFor(() =>
      expect(
        screen.getByText("A reply is already in progress"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(
        "Ordo is still answering the previous message. Try again when it finishes.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(screen.getByTestId("turn-retry")).toBeInTheDocument();
  });
});
