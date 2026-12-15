import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import Home from "@/app/page";

// Task 6: the bootstrap shell. `app/page.tsx` reads `useBootstrap()`, which
// drives the whole first-open flow (docs/miniapp-api.md §8 "First open"):
//
//   no initData        → no-telegram
//   POST /api/session  → bad_session/bad_initdata → error, else continue
//   GET /api/me + GET /api/gate
//   gate.subscribed===false     → gate
//   me.balance_cents <= 0       → no-balance
//   otherwise                   → ready
//
// `window.Telegram` is stubbed per test (including the absent case) and
// `global.fetch` is stubbed so no network is touched. Each call goes to the
// Mini App's own Next.js routes, never to Ordo (plan Global Constraints).

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stubs `window.Telegram`; `undefined` models a plain browser tab. */
function setTelegram(initData: string | undefined): void {
  window.Telegram = initData === undefined ? undefined : { WebApp: { initData } };
}

/**
 * Replaces `global.fetch` with a sync-ish stub that resolves the given handler.
 * Returns the mock so tests can assert the exact call sequence (e.g. how many
 * times `/api/session` was re-exchanged).
 */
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("bootstrap", () => {
  // The bootstrap polls for `initData` for a short window before giving up
  // (the Telegram script can attach its WebApp object a moment after mount).
  // When it is missing *forever*, the fallback appears only after that timeout,
  // never on the first render tick.
  it("shows Open in Telegram when initData is missing", async () => {
    vi.useFakeTimers();
    setTelegram(undefined);
    const fetchMock = mockFetch(() => {
      throw new Error("fetch must not be called without initData");
    });

    render(<Home />);

    // Still on the loading screen until the poll window elapses.
    expect(screen.queryByTestId("open-in-telegram")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    vi.useRealTimers();

    expect(await screen.findByTestId("open-in-telegram")).toBeInTheDocument();
    expect(screen.getByText(/open this .* telegram/i)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Regression: inside the real Telegram webview the script (`telegram-web-app.js`)
  // can populate `window.Telegram.WebApp.initData` a moment *after* the first
  // render. A synchronous read on the first tick wrongly showed "Open this
  // inside Telegram" even though we were inside Telegram. The bootstrap must
  // wait briefly, then proceed once initData appears.
  it("proceeds when initData arrives shortly after mount", async () => {
    vi.useFakeTimers();
    setTelegram(undefined);
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: false, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    // Telegram attaches its WebApp ~300ms after mount.
    setTimeout(() => setTelegram("auth_date=1&hash=abc"), 300);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    // Let the subsequent fetch chain (session → me → gate) settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    vi.useRealTimers();
    expect(await screen.findByTestId("gate-screen")).toBeInTheDocument();
    expect(screen.queryByTestId("open-in-telegram")).not.toBeInTheDocument();
  });

  it("shows the gate screen when not subscribed", async () => {
    setTelegram("auth_date=1&hash=abc");
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({
          subscribed: false,
          channels: [
            { target: "@ordo_news", title: "Ordo News", url: "https://t.me/ordo_news" },
          ],
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("gate-screen")).toBeInTheDocument();
  });

  it("shows the balance wall at zero balance", async () => {
    setTelegram("auth_date=1&hash=abc");
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 0, balance_usd: 0 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("balance-wall")).toBeInTheDocument();
  });

  it("renders the chat shell when ready", async () => {
    setTelegram("auth_date=1&hash=abc");
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
  });

  // Telegram's SDK contract: once the app is ready, call `WebApp.ready()` so
  // the webview hides its loading placeholder. Called once initData is found.
  it("calls WebApp.ready() once initData is found", async () => {
    const ready = vi.fn();
    window.Telegram = { WebApp: { initData: "auth_date=1&hash=abc", ready } };
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(ready).toHaveBeenCalledTimes(1);
  });

  // The Telegram client paints its own header/background chrome with a default
  // (often blue) color. We recolor it to the app's black on bootstrap so the
  // bar reads as part of the canvas. Best-effort: methods are optional.
  it("recolors the Telegram chrome to the app background", async () => {
    const setHeaderColor = vi.fn();
    const setBackgroundColor = vi.fn();
    window.Telegram = {
      WebApp: {
        initData: "auth_date=1&hash=abc",
        setHeaderColor,
        setBackgroundColor,
      },
    };
    mockFetch((url) => {
      if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
      if (url === "/api/me")
        return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
      if (url === "/api/gate")
        return jsonResponse({ subscribed: true, channels: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(setHeaderColor).toHaveBeenCalledWith("#000000");
    expect(setBackgroundColor).toHaveBeenCalledWith("#000000");
  });

  // Review Focus 3: a 401 bad_session from a later call re-exchanges initData
  // exactly once (a ref guard stops a loop); if the call still fails, the UI
  // errors rather than spinning forever.
  it("re-exchanges once on bad_session then errors", async () => {
    setTelegram("auth_date=1&hash=abc");
    let sessionCalls = 0;
    let meCalls = 0;
    mockFetch((url) => {
      if (url === "/api/session") {
        sessionCalls += 1;
        return jsonResponse({ user: { id: 1 } });
      }
      if (url === "/api/me") {
        meCalls += 1;
        return jsonResponse({ code: "bad_session" }, 401);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("bad_session");
    // Exactly one re-exchange: the initial POST plus a single retry.
    expect(sessionCalls).toBe(2);
    // The retried call ran once more, then the guard stopped any further loop.
    expect(meCalls).toBe(2);
  });
});
