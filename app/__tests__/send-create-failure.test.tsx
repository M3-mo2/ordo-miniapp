import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// D1: a failed `POST /api/conversations` used to clear the composer and leave no
// bubble, toast or banner — the typed message was gone. The draft (and pending
// attachment) now stay until the server accepts the conversation, with the
// reason and a retry on screen.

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

const CREATED: Conversation = {
  id: "c_new",
  title: "New chat",
  created_at: "2026-10-21T12:00:00Z",
  updated_at: "2026-10-21T12:00:00Z",
  message_count: 0,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a conversation create refused before the message is sent", () => {
  it("keeps the draft, shows the error, and retries the send", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    let createCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST") {
          createCalls += 1;
          if (createCalls === 1) {
            return jsonResponse({ code: "invalid_session" }, 401);
          }
          return jsonResponse(CREATED, 201);
        }
        if (url === "/api/conversations") return jsonResponse([]);
        if (url === "/api/conversations/c_new/messages") {
          return sseResponse([
            'event: done\ndata: {"reply":"Sent after the retry."}\n\n',
          ]);
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.type(input, "do not lose me{Enter}");

    // The rejection is visible and the draft is still exactly what was typed.
    const error = await screen.findByTestId("send-error");
    expect(error).toHaveTextContent("Your session expired");
    expect(input.value).toBe("do not lose me");
    // No bubble was created, because no conversation was accepted.
    expect(screen.queryAllByTestId("message-user")).toHaveLength(0);

    await user.click(screen.getByTestId("send-retry"));

    // The retry creates the conversation and sends the retained draft. The
    // reply is also mirrored into the sr-only announcement, so match all.
    expect(
      (await screen.findAllByText("Sent after the retry.")).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);
    expect(screen.getByTestId("message-user")).toHaveTextContent(
      "do not lose me",
    );
    expect(input.value).toBe("");
    expect(screen.queryByTestId("send-error")).not.toBeInTheDocument();

    await waitFor(() => expect(createCalls).toBe(2));
  });
});
