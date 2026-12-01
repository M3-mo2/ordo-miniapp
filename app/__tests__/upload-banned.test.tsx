import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A ban is terminal on the *upload* path too.
//
// docs/miniapp-api.md §3 `banned`: "Show a 'you are blocked' screen. Do not
// retry." The uploads route passes Ordo's 403 `{ code: "banned" }` through
// verbatim, and `uploadErrorMessage` used to fall to its default line
// ("Couldn't upload that file. Try again.") while the composer stayed live —
// retry advice on a decision, and no blocked screen until the next send.
//
// The rule from the turn path holds here: no surface may answer a ban with a
// retry, so an upload's ban escalates to the same terminal screen.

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

describe("a ban that surfaces on the upload route", () => {
  it("replaces the shell with the blocked screen and never says 'try again'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    // The ban is applied after a good bootstrap: the exchange succeeds, then
    // the upload answers 403 banned.
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as RequestInfo).toString();
      calls.push(url);

      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      if (url === "/api/conversations/c_old")
        return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
      if (url === "/api/conversations/c_new")
        return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
      if (url === "/api/conversations/c_old/uploads")
        return jsonResponse({ code: "banned" }, 403);
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    const input = screen.getByTestId("file-input") as HTMLInputElement;
    await user.upload(input, new File(["hello"], "notes.txt", { type: "text/plain" }));

    const blocked = await screen.findByTestId("blocked-screen");
    expect(blocked).toHaveTextContent(/you are blocked/i);
    // The shell — and with it the composer and its picker — is gone, so no
    // control is left that could send the refused request again.
    expect(screen.queryByTestId("chat-shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("file-input")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn't upload/i)).not.toBeInTheDocument();

    // No re-evaluation: a ban must not call refresh(), whose /api/me answers
    // 200 and would put the composer back.
    await waitFor(() => expect(calls.filter((u) => u === "/api/me")).toHaveLength(1));
    expect(calls.filter((u) => u === "/api/gate")).toHaveLength(1);
    expect(calls.filter((u) => u === "/api/session")).toHaveLength(1);
  });
});
