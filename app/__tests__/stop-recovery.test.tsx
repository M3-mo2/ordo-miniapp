import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// N8: a stale session or a stale conversation id refused by the stop route is
// not a transport error, so it must not end as a plain "Stopped." behind a dead
// shell.
//
// docs/miniapp-api.md 4 lists `401 bad_session` and `404 not_found` among the
// stop route's errors. The send path already recovers from both (3
// `bad_session`: one re-exchange; 8(b): drop the stale id); the stop route used
// to swallow them. These tests drive the whole shell, so they prove the
// recovery effects actually run — not just that the hook set a code.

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

describe("a stop answered with a stale-session refusal", () => {
  it("re-exchanges once and keeps the composer, instead of 'Stopped.'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"hal"}\n\n'));
      },
    });

    const calls: string[] = [];
    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as RequestInfo).toString();
      calls.push(url);

      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me") {
        meCalls += 1;
        // The second call is the post-stop refresh: the dead cookie answers
        // `bad_session`, then the re-exchange repairs it.
        return meCalls === 2
          ? jsonResponse({ code: "bad_session" }, 401)
          : jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      }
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
        return jsonResponse({ code: "bad_session" }, 401);
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    await user.type(screen.getByRole("textbox"), "hi{Enter}");
    await screen.findByText("hal");
    // The Stop target ignores taps inside the 400 ms send window (the
    // double-tap fix); a deliberate stop waits it out.
    await new Promise((resolve) => setTimeout(resolve, 450));
    await user.click(await screen.findByRole("button", { name: "Stop" }));

    // The recovery ran: a second exchange and the reload that follows it.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/session")).toHaveLength(2),
    );
    expect(calls.filter((u) => u === "/api/me")).toHaveLength(3);

    // Still a live shell: not a blocked screen, not an error, not "Stopped.".
    expect(screen.getByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByTestId("blocked-screen")).not.toBeInTheDocument();
    expect(screen.queryByText(/you are blocked/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/stopped/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
  });
});

describe("a stop answered with a stale conversation id", () => {
  it("drops the id and refreshes the list, instead of 'Stopped.'", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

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
        return jsonResponse({ code: "not_found" }, 404);
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]);

    await user.type(screen.getByRole("textbox"), "hi{Enter}");
    await screen.findByText("hal");
    // The Stop target ignores taps inside the 400 ms send window (the
    // double-tap fix); a deliberate stop waits it out.
    await new Promise((resolve) => setTimeout(resolve, 450));
    await user.click(await screen.findByRole("button", { name: "Stop" }));

    // 8(b): the stale id is forgotten and the thread with it.
    await waitFor(() =>
      expect(calls.filter((u) => u === "/api/conversations")).toHaveLength(2),
    );
    await waitFor(() => expect(screen.queryByText("hal")).not.toBeInTheDocument());

    expect(screen.getByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.queryByText(/stopped/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
  });
});
