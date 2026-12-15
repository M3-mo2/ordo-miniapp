import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// D11: reloading with the Telegram hash dropped the open conversation and showed
// "How can I help?" while its history was still on the server. The selected id
// now lives in localStorage, is restored on boot, and a missing row produces one
// honest notice instead of a silent empty state.

const SELECTED_KEY = "ordo:selected-conversation";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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
    message_count: 2,
  },
];

function mockFetch(history: (cid: string) => Response | undefined) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
    if (url === "/api/me")
      return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
    if (url === "/api/gate")
      return jsonResponse({ subscribed: true, channels: [] });
    if (url === "/api/conversations") return jsonResponse(CONVERSATIONS);
    const routed = history(url);
    if (routed) return routed;
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("reloading the app", { timeout: 15_000 }, () => {
  it("restores the last open conversation and its history", async () => {
    setTelegram("auth_date=1&hash=abc");
    window.localStorage.setItem(SELECTED_KEY, "c_old");
    mockFetch((url) =>
      url === "/api/conversations/c_old"
        ? jsonResponse({
            meta: CONVERSATIONS[0],
            messages: [
              { role: "user", content: "morning from the old thread" },
              { role: "assistant", content: "good morning" },
            ],
          })
        : undefined,
    );

    render(<Home />);

    expect(
      await screen.findByText("morning from the old thread", undefined, {
        timeout: 5_000,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("good morning").length).toBeGreaterThan(0);
    expect(window.localStorage.getItem(SELECTED_KEY)).toBe("c_old");
  });

  it("shows one notice when the stored conversation no longer exists", async () => {
    setTelegram("auth_date=1&hash=abc");
    window.localStorage.setItem(SELECTED_KEY, "c_gone");
    mockFetch(() => undefined);

    render(<Home />);

    expect(await screen.findByTestId("restore-notice")).toHaveTextContent(
      "Couldn't restore your last chat",
    );
    // The dead id is forgotten so it cannot produce a notice on every boot.
    expect(window.localStorage.getItem(SELECTED_KEY)).toBeNull();
  });
});
