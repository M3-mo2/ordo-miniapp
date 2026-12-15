import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import { useTelegramViewport } from "@/hooks/use-telegram-viewport";
import type { Conversation } from "@/lib/types";

// Telegram viewport / launch-sequence behavior:
//   - `expand()` only when the client did not already open expanded,
//   - `disableVerticalSwipes()` when the SDK provides it (and no throw when not),
//   - the native `BackButton` following the open conversation,
//   - `viewportChanged` updating the stable height, with no render on a no-op,
//   - a plain browser tab (no `window.Telegram`) rendering unchanged.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Routes the ready-state fetches, including a one-row conversation list. */
function mockReadyFetch(): ReturnType<typeof vi.fn> {
  const conversations: Conversation[] = [
    {
      id: "c_1",
      title: "Morning notes",
      created_at: "2026-10-21T12:00:00Z",
      updated_at: "2026-10-21T12:00:00Z",
      message_count: 0,
    },
  ];
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
    if (url === "/api/me")
      return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
    if (url === "/api/gate")
      return jsonResponse({ subscribed: true, channels: [] });
    if (url === "/api/conversations") return jsonResponse(conversations);
    if (url === "/api/conversations/c_1")
      return jsonResponse({ meta: conversations[0], messages: [] });
    throw new Error(`unexpected fetch: ${url}`);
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

describe("Telegram launch sequence", () => {
  it("calls expand() once and disableVerticalSwipes() when not expanded", async () => {
    const expand = vi.fn();
    const disableVerticalSwipes = vi.fn();
    window.Telegram = {
      WebApp: {
        initData: "auth_date=1&hash=abc",
        isExpanded: false,
        expand,
        disableVerticalSwipes,
      },
    };
    mockReadyFetch();

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(expand).toHaveBeenCalledTimes(1);
    expect(disableVerticalSwipes).toHaveBeenCalledTimes(1);
  });

  it("does not call expand() when the client is already expanded", async () => {
    const expand = vi.fn();
    const disableVerticalSwipes = vi.fn();
    window.Telegram = {
      WebApp: {
        initData: "auth_date=1&hash=abc",
        isExpanded: true,
        expand,
        disableVerticalSwipes,
      },
    };
    mockReadyFetch();

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(expand).not.toHaveBeenCalled();
    expect(disableVerticalSwipes).toHaveBeenCalledTimes(1);
  });

  it("does not throw when disableVerticalSwipes() is absent", async () => {
    window.Telegram = {
      WebApp: {
        initData: "auth_date=1&hash=abc",
        isExpanded: true,
      },
    };
    mockReadyFetch();

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
  });
});

describe("Telegram BackButton", () => {
  it("is shown with a conversation open, hidden on the list, and returns to the list", async () => {
    const user = userEvent.setup();
    const show = vi.fn();
    const hide = vi.fn();
    let backHandler: (() => void) | undefined;
    const onClick = vi.fn((callback: () => void) => {
      backHandler = callback;
    });
    const offClick = vi.fn();
    window.Telegram = {
      WebApp: {
        initData: "auth_date=1&hash=abc",
        isExpanded: true,
        BackButton: { show, hide, onClick, offClick },
      },
    };
    mockReadyFetch();

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // On the list (no conversation selected) the button is hidden.
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(show).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Open a conversation: the native button appears.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await waitFor(() => expect(show).toHaveBeenCalled());
    expect(screen.queryByTestId("sidebar")).not.toBeInTheDocument();

    // Tapping the native back button returns to the list (the sidebar) and
    // hides the button again.
    await act(async () => {
      backHandler?.();
    });
    expect(await screen.findByTestId("sidebar")).toBeInTheDocument();
    await waitFor(() => expect(hide.mock.calls.length).toBeGreaterThanOrEqual(2));
  });
});

/** Probe that renders the hook's value and counts renders. */
function ViewportProbe({ onRender }: { onRender: () => void }) {
  const height = useTelegramViewport();
  onRender();
  return <span data-testid="viewport-height">{height ?? "none"}</span>;
}

describe("useTelegramViewport", () => {
  it("updates on viewportChanged and skips a render when the value is unchanged", async () => {
    const onRender = vi.fn();
    let viewportHandler: (() => void) | undefined;
    const onEvent = vi.fn((event: string, handler: () => void) => {
      if (event === "viewportChanged") viewportHandler = handler;
    });
    const offEvent = vi.fn();
    const webApp = {
      initData: "auth_date=1&hash=abc",
      viewportStableHeight: 700,
      onEvent,
      offEvent,
    };
    window.Telegram = { WebApp: webApp };

    const { unmount } = render(<ViewportProbe onRender={onRender} />);

    // Seeded from the current stable height once the effect runs.
    await waitFor(() =>
      expect(screen.getByTestId("viewport-height")).toHaveTextContent("700"),
    );
    expect(onEvent).toHaveBeenCalledWith("viewportChanged", expect.any(Function));
    expect(onEvent).toHaveBeenCalledWith("safeAreaChanged", expect.any(Function));

    const renders = onRender.mock.calls.length;
    // Same value: the setter must bail out, so no extra render.
    webApp.viewportStableHeight = 700;
    await act(async () => {
      viewportHandler?.();
    });
    expect(onRender).toHaveBeenCalledTimes(renders);

    // New value: exactly one re-render with the new height.
    webApp.viewportStableHeight = 520;
    await act(async () => {
      viewportHandler?.();
    });
    await waitFor(() =>
      expect(screen.getByTestId("viewport-height")).toHaveTextContent("520"),
    );
    expect(onRender.mock.calls.length).toBeGreaterThan(renders);

    unmount();
    expect(offEvent).toHaveBeenCalledWith("viewportChanged", expect.any(Function));
  });

  it("renders with no window.Telegram and returns null", () => {
    expect(() => render(<ViewportProbe onRender={() => {}} />)).not.toThrow();
    expect(screen.getByTestId("viewport-height")).toHaveTextContent("none");
  });
});

describe("no Telegram SDK", () => {
  it("renders the app without throwing when window.Telegram is absent", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(() => {
      throw new Error("fetch must not be called without initData");
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    expect(screen.queryByTestId("open-in-telegram")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    vi.useRealTimers();

    expect(await screen.findByTestId("open-in-telegram")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
