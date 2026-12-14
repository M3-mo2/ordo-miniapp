import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A failed turn must explain itself and offer a retry when one can help.
// The alert copy comes from `lib/turn-errors.ts`; the retry re-sends the last
// user text through the composer's send path without adding a second bubble.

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

describe("a failed turn", { timeout: 20_000 }, () => {
  it("explains an llm_timeout and retries the last user message without a second bubble", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    let messageCalls = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/messages") {
          messageCalls += 1;
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (messageCalls === 1) {
            return sseResponse([
              'event: delta\ndata: {"t":"Half an ans"}\n\n',
              'event: error\ndata: {"code":"llm_timeout"}\n\n',
            ]);
          }
          return sseResponse([
            'event: done\ndata: {"reply":"Second try finished."}\n\n',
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
    await user.type(screen.getByRole("textbox"), "please retry me{Enter}");

    // The strip names the cause and what to do, and the partial stays.
    expect(await screen.findByText("The model took too long")).toBeVisible();
    expect(
      screen.getByText(
        "It stopped before finishing. Your message is still here \u2014 try again.",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByTestId("message-assistant")).getByText("Half an ans"),
    ).toBeVisible();

    const retry = screen.getByTestId("turn-retry");
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);

    await user.click(retry);

    await waitFor(() => expect(messageCalls).toBe(2));
    // ordo #231: the retry carries the flag that stops Ordo appending a second
    // copy of the user's message.
    expect(bodies[1]).toEqual({ text: "please retry me", retry: true });
    // The retry did not add a second user bubble, and cleared the failure once
    // the new turn succeeded.
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);
    expect(
      await within(screen.getByTestId("message-assistant")).findByText(
        "Second try finished.",
      ),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByTestId("turn-retry")).not.toBeInTheDocument(),
    );
  });

  it("explains a stream that ended without a terminal frame as Connection lost", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/messages")
          return sseResponse([
            'event: delta\ndata: {"t":"Half an ans"}\n\n',
          ]);
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "lost reply{Enter}");

    // The client now keeps reconnecting for its window before it gives up, so
    // this assertion waits past that window rather than the 1 s default.
    expect(
      await screen.findByText("Connection lost", undefined, { timeout: 10_000 }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "The reply stopped arriving. Your message is still here \u2014 try again.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("turn-retry")).toBeInTheDocument();
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);
    expect(
      within(screen.getByTestId("message-assistant")).getByText("Half an ans"),
    ).toBeVisible();
    // Never the generic copy for a closed stream.
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
  });

  it("D8: shows the Retry-After as a wait and disables the retry", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlOf(input);
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      if (url === "/api/conversations/c_old")
        return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
      if (url === "/api/conversations/c_old/messages") {
        return new Response(JSON.stringify({ code: "rate_limited" }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "1",
          },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    expect(await screen.findByText("Slow down")).toBeVisible();
    expect(
      screen.getByText("Wait 1 second before trying again."),
    ).toBeVisible();
    const retry = screen.getByTestId("turn-retry");
    expect(retry).toBeDisabled();
    expect(retry).toHaveTextContent("Try again (1s)");
    // After the cooldown the button becomes available again.
    await waitFor(() => expect(retry).toBeEnabled(), { timeout: 10_000 });
  });

  it.each([
    ["content_blocked", "That reply was blocked."],
    ["stopped", "Stopped."],
  ])("never offers a retry for %s", async (code, copy) => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
        if (url === "/api/conversations/c_old")
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        if (url === "/api/conversations/c_old/messages")
          return sseResponse([
            'event: delta\ndata: {"t":"partial"}\n\n',
            `event: error\ndata: ${JSON.stringify({ code })}\n\n`,
          ]);
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    expect(await screen.findByText(copy)).toBeVisible();
    expect(screen.queryByTestId("turn-retry")).not.toBeInTheDocument();
  });
});
