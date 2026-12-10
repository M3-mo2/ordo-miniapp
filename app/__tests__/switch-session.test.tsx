import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import Home from "@/app/page";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

function initDataFor(userId: number): string {
  return new URLSearchParams({
    auth_date: "1",
    user: JSON.stringify({ id: userId, first_name: "Test" }),
    hash: "abc",
  }).toString();
}

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return handler(url, init);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("session account switch", () => {
  it("asks before replacing a different account, then re-posts with confirmation", async () => {
    setTelegram(initDataFor(2002));
    const bodies: Array<Record<string, unknown>> = [];
    let sessionCalls = 0;

    mockFetch((url, init) => {
      if (url === "/api/session") {
        sessionCalls += 1;
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (sessionCalls === 1) {
          return jsonResponse({ code: "switch_required" }, 409);
        }
        return jsonResponse({ user: { id: 2002 } });
      }
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate") return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("switch-account-dialog")).toBeInTheDocument();
    // Nothing was exchanged behind the user's back.
    expect(sessionCalls).toBe(1);
    expect(bodies[0].confirmSwitch).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: /switch account/i }));

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(sessionCalls).toBe(2);
    expect(bodies[1]).toMatchObject({ confirmSwitch: true });
  });

  it("keeps the old session when the switch is cancelled", async () => {
    setTelegram(initDataFor(2002));
    let sessionCalls = 0;

    mockFetch((url) => {
      if (url === "/api/session") {
        sessionCalls += 1;
        return jsonResponse({ code: "switch_required" }, 409);
      }
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate") return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("switch-account-dialog")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /keep current account/i }),
    );

    // The old cookie is still good, so the app becomes usable again without a
    // second exchange (and without auto-confirming the switch).
    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(sessionCalls).toBe(1);
  });
});
