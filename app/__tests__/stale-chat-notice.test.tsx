import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// The stale-chat notice: when a send fails with `not_found`, the id is gone.
// The shell must not silently drop the user's text into a brand-new chat — it
// shows one notice above the kept message and re-sends that message through the
// normal send path. A later failure must not repeat the notice, another error
// code must never show it, and a real conversation switch clears it.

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

function conversation(id: string, title: string): Conversation {
  return {
    id,
    title,
    created_at: "2026-10-21T12:00:00Z",
    updated_at: "2026-10-21T12:00:00Z",
    message_count: 0,
  };
}

const STALE = conversation("c_stale", "Stale chat");
const OTHER = conversation("c_other", "Other chat");
const FRESH = conversation("c_fresh", "Reopened chat");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a send whose conversation vanished", { timeout: 15_000 }, () => {
  it("shows one notice and re-sends the kept message into the new chat", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    let listCalls = 0;
    let createCalls = 0;
    const messagePosts: Array<{ url: string; body: Record<string, unknown> }> =
      [];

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
          return jsonResponse(FRESH, 201);
        }
        if (url === "/api/conversations") {
          listCalls += 1;
          // The first load has the soon-stale chat; the refresh drops it.
          return jsonResponse(listCalls === 1 ? [STALE, OTHER] : [OTHER, FRESH]);
        }
        if (url === "/api/conversations/c_stale")
          return jsonResponse({ meta: STALE, messages: [] });
        if (url === "/api/conversations/c_stale/messages")
          return jsonResponse({ code: "not_found" }, 404);
        if (url === "/api/conversations/c_fresh/messages") {
          messagePosts.push({
            url,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return sseResponse([
            'event: done\ndata: {"reply":"reopened answer"}\n\n',
          ]);
        }
        if (url === "/api/conversations/c_other")
          return jsonResponse({ meta: OTHER, messages: [] });
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "keep me{Enter}");

    // Exactly one notice, and it sits above the kept user message.
    expect(await screen.findByTestId("chat-reopened")).toHaveTextContent(
      "This chat no longer exists on the server, so it was reopened as a new one. Your message below was kept.",
    );
    expect(screen.getAllByTestId("chat-reopened")).toHaveLength(1);
    // A stale id is the reopened path, never the closed-stream path.
    expect(screen.queryByText("Connection lost")).not.toBeInTheDocument();
    expect(screen.queryByTestId("turn-retry")).not.toBeInTheDocument();

    const userMessages = screen.getAllByTestId("message-user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toHaveTextContent("keep me");

    // The kept text was re-sent to the new id through the normal send path.
    await waitFor(() => expect(createCalls).toBe(1));
    await waitFor(() =>
      expect(
        messagePosts.some(
          (post) =>
            post.url === "/api/conversations/c_fresh/messages" &&
            post.body.text === "keep me",
        ),
      ).toBe(true),
    );

    // §8(b) still holds: the dead chat is gone from the refreshed list.
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));

    // It is not the generic error strip.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      await within(screen.getByTestId("message-assistant")).findByText(
        "reopened answer",
      ),
    ).toBeInTheDocument();
  });

  it("shows the notice once for two not_found failures in a row", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    const created = [
      conversation("c_fresh", "Reopened chat"),
      conversation("c_fresh2", "Reopened again"),
    ];
    let createCalls = 0;
    const messagePosts: Array<{ url: string; body: Record<string, unknown> }> =
      [];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST") {
          const made = created[Math.min(createCalls, created.length - 1)];
          createCalls += 1;
          return jsonResponse(made, 201);
        }
        if (url === "/api/conversations") return jsonResponse([STALE]);
        if (url === "/api/conversations/c_stale")
          return jsonResponse({ meta: STALE, messages: [] });
        if (url === "/api/conversations/c_stale/messages")
          return jsonResponse({ code: "not_found" }, 404);
        if (url === "/api/conversations/c_fresh/messages") {
          messagePosts.push({
            url,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          // The very next send fails the same way, in the reopened chat.
          return jsonResponse({ code: "not_found" }, 404);
        }
        if (url === "/api/conversations/c_fresh2/messages") {
          messagePosts.push({
            url,
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return sseResponse(['event: done\ndata: {"reply":"finally ok"}\n\n']);
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "twice{Enter}");

    // Two stale ids in a row: still a single notice row.
    await waitFor(() => expect(createCalls).toBe(2));
    await waitFor(() =>
      expect(
        messagePosts.some(
          (post) =>
            post.url === "/api/conversations/c_fresh2/messages" &&
            post.body.text === "twice",
        ),
      ).toBe(true),
    );
    expect(screen.getAllByTestId("chat-reopened")).toHaveLength(1);
    expect(screen.getAllByTestId("message-user")).toHaveLength(1);
    expect(screen.getByTestId("message-user")).toHaveTextContent("twice");
    expect(
      await within(screen.getByTestId("message-assistant")).findByText(
        "finally ok",
      ),
    ).toBeInTheDocument();
  });

  it.each(["llm_timeout", "error"])(
    "never shows the notice for a %s failure",
    async (code) => {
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
            return jsonResponse(FRESH, 201);
          }
          if (url === "/api/conversations") return jsonResponse([STALE]);
          if (url === "/api/conversations/c_stale")
            return jsonResponse({ meta: STALE, messages: [] });
          if (url === "/api/conversations/c_stale/messages")
            return sseResponse([
              `event: error\ndata: ${JSON.stringify({ code })}\n\n`,
            ]);
          throw new Error(`unexpected fetch: ${url}`);
        },
      );
      global.fetch = fetchMock as unknown as typeof fetch;

      render(<Home />);
      await screen.findByTestId("chat-shell");

      await user.click(screen.getByRole("button", { name: /conversations/i }));
      await user.click(
        (await screen.findAllByTestId("sidebar-conversation"))[0],
      );
      await user.type(screen.getByRole("textbox"), "fail me{Enter}");

      // The existing turn-error path still explains it and offers a retry.
      expect(await screen.findByTestId("turn-error")).toBeInTheDocument();
      expect(screen.getByTestId("turn-retry")).toBeInTheDocument();
      expect(screen.queryByTestId("chat-reopened")).not.toBeInTheDocument();
      expect(screen.getByTestId("message-user")).toHaveTextContent("fail me");
      expect(createCalls).toBe(0);
    },
  );

  it("clears the notice when the conversation changes", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");

    let listCalls = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method === "POST")
          return jsonResponse(FRESH, 201);
        if (url === "/api/conversations") {
          listCalls += 1;
          return jsonResponse(listCalls === 1 ? [STALE, OTHER] : [OTHER, FRESH]);
        }
        if (url === "/api/conversations/c_stale")
          return jsonResponse({ meta: STALE, messages: [] });
        if (url === "/api/conversations/c_stale/messages")
          return jsonResponse({ code: "not_found" }, 404);
        if (url === "/api/conversations/c_fresh/messages")
          return sseResponse(['event: done\ndata: {"reply":"ok"}\n\n']);
        if (url === "/api/conversations/c_other")
          return jsonResponse({
            meta: OTHER,
            messages: [{ role: "user", content: "other history" }],
          });
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "keep me{Enter}");
    expect(await screen.findByTestId("chat-reopened")).toBeInTheDocument();

    // Switch to another conversation: the notice belongs to the old one.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    const otherRow = rows.find((row) => row.textContent?.includes("Other chat"));
    expect(otherRow).toBeDefined();
    await user.click(otherRow!);

    expect(
      await screen.findByText("other history"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("chat-reopened")).not.toBeInTheDocument();
  });
});
