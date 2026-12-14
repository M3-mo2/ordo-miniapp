import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A ban that surfaces on the *stop* route is terminal too.
//
// docs/miniapp-api.md 4 lists `403 banned` among POST .../stop's errors, and 3
// says a ban is checked on every user-scoped request: "No path may answer it
// with a retry or with silence." The stop fetch used to ignore its response
// and end the turn as "Stopped.", so a ban landing mid-turn left the composer
// live and the blocked screen only appeared on the next send.
//
// The fix reads the envelope and escalates: the shell goes, and with it the
// stop button itself.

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

describe("a ban that surfaces on the stop route", () => {
  it("replaces the shell with the blocked screen mid-turn, never 'try again'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    // A stream that stays open: the turn is live, so Stop is pressable.
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"hal"}\n\n'));
      },
    });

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
      if (url === "/api/conversations/c_old/messages")
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      if (url === "/api/conversations/c_old/stop")
        return jsonResponse({ code: "banned" }, 403);
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    // The partial delta arrives, so the turn is streaming and Stop exists.
    await screen.findByText("hal");
    // Wait out the 400 ms send window (the double-tap guard).
    await new Promise((resolve) => setTimeout(resolve, 450));
    await user.click(await screen.findByRole("button", { name: "Stop" }));

    const blocked = await screen.findByTestId("blocked-screen");
    expect(blocked).toHaveTextContent(/you are blocked/i);
    expect(blocked).toHaveTextContent(/contact the bot's operator/i);
    // The shell is gone, and with it the composer and the Stop button that
    // asked the refused question.
    expect(screen.queryByTestId("chat-shell")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
    // Ended as a ban, not as a stopped turn: no "Stopped." line under a ban.
    expect(screen.queryByText(/stopped/i)).not.toBeInTheDocument();

    // No re-evaluation: a ban must not call refresh(), whose /api/me answers
    // 200 and would put the composer back.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/me")).toHaveLength(1),
    );
    expect(calls.filter((u) => u === "/api/gate")).toHaveLength(1);
    expect(calls.filter((u) => u === "/api/session")).toHaveLength(1);
  });
});
