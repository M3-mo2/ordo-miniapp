import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import RootLayout from "@/app/layout";
import { resetToasts } from "@/lib/toast";
import type { Conversation } from "@/lib/types";

// `next/font/google` is a build-time transform; jsdom also lacks matchMedia
// (the toast host reads it). The toast surface is the point of the last test, so the
// page is rendered inside the real root layout.
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  IBM_Plex_Sans_Arabic: () => ({ variable: "--font-arabic-sans" }),
}));
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const layoutParams = Promise.resolve({});

// The user-visible audit findings, driven through the real shell:
//   - a failed history load says so and retries (never a blank "empty" chat);
//   - the optimistic user turn carries the uploaded filename;
//   - retry resends that filename and replaces the failed partial;
//   - `busy` reads as "a reply is already in progress", not a crash.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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

function mockFetch(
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
    if (url === "/api/gate")
      return jsonResponse({ subscribed: true, channels: [] });
    if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

async function openOldConversation(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByTestId("chat-shell");
  await user.click(screen.getByRole("button", { name: /conversations/i }));
  const rows = await screen.findAllByTestId("sidebar-conversation");
  await user.click(rows[1]);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("the shell's audit fixes", { timeout: 15_000 }, () => {
  it("shows a retryable error instead of an empty thread when history fails", async () => {
    const user = userEvent.setup();
    window.Telegram = { WebApp: { initData: "auth_date=1&hash=abc" } };
    let failHistory = true;
    mockFetch((url) => {
      if (url !== "/api/conversations/c_old") return undefined;
      if (failHistory) return jsonResponse({ code: "error" }, 500);
      return jsonResponse({
        meta: CONVERSATIONS[1],
        messages: [
          { role: "user", content: "the real first message" },
          { role: "assistant", content: "and its answer" },
        ],
      });
    });

    render(
      <RootLayout params={layoutParams}>
        <Home />
      </RootLayout>,
    );
    await openOldConversation(user);

    // The thread is blank, but it says why — not "this chat is empty".
    expect(await screen.findByTestId("history-error")).toHaveTextContent(
      "Couldn't load this chat",
    );
    expect(screen.queryByTestId("message-user")).not.toBeInTheDocument();

    failHistory = false;
    await user.click(screen.getByTestId("history-retry"));

    expect(await screen.findByTestId("message-user")).toHaveTextContent(
      "the real first message",
    );
    expect(screen.queryByTestId("history-error")).not.toBeInTheDocument();
  });

  it("keeps a sent file's filename in the thread and on retry", async () => {
    const user = userEvent.setup();
    window.Telegram = { WebApp: { initData: "auth_date=1&hash=abc" } };
    let attempt = 0;
    const bodies: Array<Record<string, unknown>> = [];
    mockFetch((url, init) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
      }
      if (url === "/api/conversations/c_old/uploads") {
        return jsonResponse({ filename: "notes for review.txt" });
      }
      if (url === "/api/conversations/c_old/messages") {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        attempt += 1;
        return attempt === 1
          ? sseResponse([
              frame("turn_started", { turn_id: "t_file" }),
              frame("delta", { t: "Reading " }),
              frame("error", { code: "ai_unavailable" }),
            ])
          : sseResponse([
              frame("turn_started", { turn_id: "t_retry" }),
              frame("done", { reply: "Read it." }),
            ]);
      }
      return undefined;
    });

    render(
      <RootLayout params={layoutParams}>
        <Home />
      </RootLayout>,
    );
    await openOldConversation(user);
    await waitFor(() =>
      expect(screen.queryByTestId("history-error")).not.toBeInTheDocument(),
    );

    const file = new File(["hello"], "notes for review.txt", {
      type: "text/plain",
    });
    fireEvent.change(screen.getByTestId("file-input"), {
      target: { files: [file] },
    });
    expect(await screen.findByTestId("pending-upload")).toHaveTextContent(
      "notes for review.txt",
    );

    // File-only send: no caption, but the thread must name the document.
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(screen.getByTestId("message-user")).toHaveTextContent(
        "notes for review.txt",
      ),
    );
    expect(bodies[0]).toMatchObject({
      text: "",
      upload: "notes for review.txt",
    });

    // The turn failed mid-stream; retry keeps the file and replaces the partial.
    await user.click(await screen.findByTestId("turn-retry"));

    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toMatchObject({
      text: "",
      upload: "notes for review.txt",
      retry: true,
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("message-assistant")).toHaveLength(1),
    );
    expect(screen.getByTestId("message-assistant")).toHaveTextContent(
      "Read it.",
    );
  });

  it("shows a visible toast when an upload is refused", async () => {
    const user = userEvent.setup();
    window.Telegram = { WebApp: { initData: "auth_date=1&hash=abc" } };
    mockFetch((url) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
      }
      if (url === "/api/conversations/c_old/uploads") {
        return jsonResponse({ code: "unsupported_file_type" }, 400);
      }
      return undefined;
    });

    render(
      <RootLayout params={layoutParams}>
        <Home />
      </RootLayout>,
    );
    await openOldConversation(user);

    const file = new File(["PIXELS"], "photo.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("file-input"), {
      target: { files: [file] },
    });

    await waitFor(() => {
      expect(document.querySelector("[data-toast]")).not.toBeNull();
    });
    // D9: the toast host is anchored to the top edge, not over the composer.
    const host = screen.getByTestId("toast-host");
    expect(host.className).toContain("top-[");
    expect(host.className).not.toContain("bottom-[");
    expect(document.body.textContent).toContain("Images aren't supported");
    // No pending chip: a refused file is never silently kept.
    expect(screen.queryByTestId("pending-upload")).not.toBeInTheDocument();
  });

  it("names a 409 busy as an in-progress reply, with one surface only", async () => {
    const user = userEvent.setup();
    resetToasts();
    window.Telegram = { WebApp: { initData: "auth_date=1&hash=abc" } };
    mockFetch((url) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({ meta: CONVERSATIONS[1], messages: [] });
      }
      if (url === "/api/conversations/c_old/messages") {
        return jsonResponse({ code: "busy" }, 409);
      }
      return undefined;
    });

    render(
      <RootLayout params={layoutParams}>
        <Home />
      </RootLayout>,
    );
    await openOldConversation(user);

    await user.type(screen.getByLabelText("Message"), "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));

    const panel = await screen.findByTestId("turn-error");
    expect(panel).toHaveTextContent("A reply is already in progress");
    expect(panel).not.toHaveTextContent("Something went wrong");
    // D10: the inline card is the one announcement — no second toast.
    expect(document.querySelector("[data-toast]")).toBeNull();
  });
});
