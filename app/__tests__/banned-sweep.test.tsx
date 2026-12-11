import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// A ban is terminal on *every* user-scoped path, not only on a send/upload.
//
// docs/miniapp-api.md §3 `banned` is "checked at session exchange and on every
// user-scoped request", and the rule both the turn and upload fixes applied is:
// a decision that reaches the client terminates in the shell. Before this, the
// conversation list, the create and the history load each dropped a 403
// `banned` silently — no toast, no error text, an empty sidebar or an empty
// thread over a live composer — so a banned user was told nothing until the
// next send re-discovered the ban.
//
// The over-reach guard matters as much: a non-ban failure on the list (a 500
// with the generic code) must leave the shell exactly as it was.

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

type Handler = (url: string, init?: RequestInit) => Response | undefined;

/** A fetch mock whose conversation routes are supplied per test. */
function installFetch(handler: Handler): string[] {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
    if (url === "/api/gate") return jsonResponse({ subscribed: true, channels: [] });

    const handled = handler(url, init);
    if (handled) return handled;
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return calls;
}

// The blocked copy is the observable condition. Under a full suite running in
// another process the session → /api/me → /api/gate → list sequence can take
// longer than Testing Library's 1s default, so bind the wait explicitly. This
// is still a wait on the screen the user sees, never a sleep: the assertions
// only run once the heading is actually rendered.
const RENDER_TIMEOUT_MS = 15_000;

async function findBlockedScreen(): Promise<HTMLElement> {
  return screen.findByRole(
    "heading",
    { name: /you are blocked/i },
    { timeout: RENDER_TIMEOUT_MS },
  );
}

function expectBlocked(): void {
  expect(screen.getByTestId("blocked-screen")).toHaveTextContent(/you are blocked/i);
  expect(screen.queryByTestId("chat-shell")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.queryByText(/try again/i)).not.toBeInTheDocument();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("a ban on the conversation routes", { timeout: 15_000 }, () => {
  it("the list: 403 banned replaces the shell with the blocked screen", async () => {
    setTelegram("auth_date=1&hash=abc");
    const calls = installFetch((url) =>
      url === "/api/conversations" ? jsonResponse({ code: "banned" }, 403) : undefined,
    );

    render(<Home />);

    await findBlockedScreen();
    expectBlocked();
    // One list attempt, and no bootstrap re-evaluation: /api/me would answer
    // 200 and put the composer back.
    await waitFor(
      () =>
        expect(calls.filter((u) => u === "/api/conversations")).toHaveLength(1),
      { timeout: RENDER_TIMEOUT_MS },
    );
    expect(calls.filter((u) => u === "/api/me")).toHaveLength(1);
    expect(calls.filter((u) => u === "/api/gate")).toHaveLength(1);
    expect(calls.filter((u) => u === "/api/session")).toHaveLength(1);
  });

  it("the create: 403 banned on POST /api/conversations blocks the shell", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    installFetch((url, init) => {
      if (url !== "/api/conversations") return undefined;
      if (init?.method === "POST") return jsonResponse({ code: "banned" }, 403);
      return jsonResponse(CONVERSATIONS);
    });

    render(<Home />);
    await screen.findByTestId("chat-shell", undefined, {
      timeout: RENDER_TIMEOUT_MS,
    });

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click(
      await screen.findByTestId("sidebar-new", undefined, {
        timeout: RENDER_TIMEOUT_MS,
      }),
    );

    await findBlockedScreen();
    expectBlocked();
  });

  it("the history: 403 banned on a conversation load blocks the shell", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    installFetch((url) => {
      if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
      if (url === "/api/conversations/c_old")
        return jsonResponse({ code: "banned" }, 403);
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell", undefined, {
      timeout: RENDER_TIMEOUT_MS,
    });

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId(
      "sidebar-conversation",
      undefined,
      { timeout: RENDER_TIMEOUT_MS },
    );
    await user.click(rows[1]);

    await findBlockedScreen();
    expectBlocked();
  });

  it("guard: a generic list failure is not a ban and leaves the shell live", async () => {
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    installFetch((url) =>
      url === "/api/conversations" ? jsonResponse({ code: "error" }, 500) : undefined,
    );

    render(<Home />);
    await screen.findByTestId("chat-shell", undefined, {
      timeout: RENDER_TIMEOUT_MS,
    });
    // Give the list's rejection time to land before asserting it did nothing.
    await waitFor(
      () => expect(screen.getByTestId("chat-shell")).toBeInTheDocument(),
      { timeout: RENDER_TIMEOUT_MS },
    );

    expect(screen.queryByTestId("blocked-screen")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    expect(
      await screen.findByTestId("sidebar-empty", undefined, {
        timeout: RENDER_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
  });
});
