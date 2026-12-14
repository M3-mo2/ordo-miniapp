import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// D3: a turn refused with a stale session used to be swallowed after the silent
// re-exchange: the user bubble stayed, no answer arrived, and there was no
// banner or retry. The recovery now re-sends that same turn exactly once.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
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
    id: "c_old",
    title: "Morning notes",
    created_at: "2026-10-20T09:00:00Z",
    updated_at: "2026-10-20T09:30:00Z",
    message_count: 0,
  },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a turn refused with a stale session", () => {
  it("re-exchanges, re-sends that turn once, and answers it", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const calls: string[] = [];
    let meCalls = 0;
    let messageCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) => {
        const url = urlOf(input);
        calls.push(url);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me") {
          meCalls += 1;
          // #2 is the refresh the 401 triggers: the cookie is dead, so the
          // bootstrap re-exchanges and #3 is the post-exchange profile.
          return meCalls === 2
            ? jsonResponse({ code: "invalid_session" }, 401)
            : jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        }
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/messages") {
          messageCalls += 1;
          if (messageCalls === 1) {
            return jsonResponse({ code: "invalid_session" }, 401);
          }
          return sseResponse([
            'event: done\ndata: {"reply":"Recovered and answered."}\n\n',
          ]);
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    // The turn was sent once, re-exchanged, then re-sent once.
    await waitFor(() => expect(messageCalls).toBe(2));
    expect(calls.filter((u) => u === "/api/session")).toHaveLength(2);
    await waitFor(() => expect(meCalls).toBe(3));

    // The recovered turn is actually answered, and the one user bubble stays.
    expect(
      await within(screen.getByTestId("message-assistant")).findByText(
        "Recovered and answered.",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);
    expect(screen.queryByTestId("turn-error")).not.toBeInTheDocument();

    // No silent third attempt.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messageCalls).toBe(2);
  });
});
