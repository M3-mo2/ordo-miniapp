import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// Task 12 fix round 1: the composer's pending upload is scoped to its
// conversation.
//
// The composer uploads a document into the *currently selected* conversation's
// workspace (docs/miniapp-api.md §6) and holds the returned filename until the
// user sends. That pending file must not survive a conversation switch: sending
// it against a different conversation would be rejected `400 bad_upload`
// (the name does not exist in that workspace). Same family as Task 11's I1
// (stale cross-conversation state).
//
// The tests below drive the whole page:
//   - attach a file on conversation A, switch to B → the chip is gone and the
//     next send carries no `upload`,
//   - attach + type + Enter → the `messages` body contains `upload: "<name>"`,
//   - attach + empty text → the send is allowed and the body carries `upload`.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const DONE = 'event: done\ndata: {"reply":"ok"}\n\n';

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

function makeFile(content: string, name = "notes.txt"): File {
  return new File([content], name, { type: "text/plain" });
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
async function selectConversation(user: ReturnType<typeof userEvent.setup>, index: number) {
  await user.click(screen.getByRole("button", { name: /conversations/i }));
  const rows = await screen.findAllByTestId("sidebar-conversation");
  await user.click(rows[index]);
}

/** The parsed JSON bodies of every request to `url`. */
function bodiesTo(
  fetchMock: ReturnType<typeof vi.fn>,
  url: string,
): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([input]) => String(input) === url)
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("composer upload — conversation scoping (fix round 1)", () => {
  it("clears the pending upload when the conversation changes", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    const fetchMock = mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old/uploads")
        return jsonResponse({ filename: "notes.txt" });
      if (url === "/api/conversations/c_new/messages") return sseResponse(DONE);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Attach a document while on c_old.
    await selectConversation(user, 1);
    await user.upload(screen.getByTestId("file-input"), makeFile("hello"));
    expect(await screen.findByTestId("pending-upload")).toHaveTextContent(
      "notes.txt",
    );

    // Switch to c_new: the pending file belongs to c_old and must not follow.
    await selectConversation(user, 0);
    await waitFor(() =>
      expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument(),
    );

    // A subsequent send must not reference the stale upload name.
    await user.type(screen.getByRole("textbox"), "hi{Enter}");
    await waitFor(() =>
      expect(bodiesTo(fetchMock, "/api/conversations/c_new/messages")).toHaveLength(1),
    );
    expect(bodiesTo(fetchMock, "/api/conversations/c_new/messages")).toEqual([
      { text: "hi" },
    ]);
  });

  it("threads the stored upload name into the messages request body", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    const fetchMock = mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old/uploads")
        return jsonResponse({ filename: "notes-1.txt" });
      if (url === "/api/conversations/c_old/messages") return sseResponse(DONE);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await selectConversation(user, 1);
    await user.upload(screen.getByTestId("file-input"), makeFile("hello"));
    await screen.findByTestId("pending-upload");

    await user.type(screen.getByRole("textbox"), "summarize this");
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(bodiesTo(fetchMock, "/api/conversations/c_old/messages")).toHaveLength(1),
    );
    expect(bodiesTo(fetchMock, "/api/conversations/c_old/messages")).toEqual([
      { text: "summarize this", upload: "notes-1.txt" },
    ]);
  });

  it("allows sending an empty text when a file is pending", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    const fetchMock = mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old/uploads")
        return jsonResponse({ filename: "notes.txt" });
      if (url === "/api/conversations/c_old/messages") return sseResponse(DONE);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await selectConversation(user, 1);
    await user.upload(screen.getByTestId("file-input"), makeFile("hello"));
    await screen.findByTestId("pending-upload");

    // No text typed: the send button is enabled because a file is attached.
    const send = screen.getByRole("button", { name: /send/i });
    expect(send).toBeEnabled();
    await user.click(send);

    await waitFor(() =>
      expect(bodiesTo(fetchMock, "/api/conversations/c_old/messages")).toHaveLength(1),
    );
    // Empty text is allowed — the server substitutes the instruction (§6).
    expect(bodiesTo(fetchMock, "/api/conversations/c_old/messages")).toEqual([
      { text: "", upload: "notes.txt" },
    ]);
  });
});
