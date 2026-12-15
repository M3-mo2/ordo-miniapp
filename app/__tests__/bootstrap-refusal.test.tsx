import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import Home from "@/app/page";

// The bootstrap error screen's three distinguishable failures, from the client
// side (the copy itself is pinned in lib/__tests__/refusal.test.ts):
//
//   POST /api/session → 403 { code: "forbidden" }  → misconfigured, not "retry"
//   POST /api/session → 413 text/html (no envelope) → oversize sign-in, relaunch
//   POST /api/session → 400 { code: "bad_request" } → generic restart
//
// What is load-bearing: the 413 line must come from `res.status`, because the
// envelope is missing in practice, and a refusal must not be retried or rendered
// as a sign-out (`no-telegram`).

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

function mockSessionOnly(
  handler: (url: string) => Response,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes("/api/session")) return handler(url);
    throw new Error(`unexpected request after a failed session: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("bootstrap error screen", () => {
  it("tells a 403 forbidden it is a misconfiguration, once, and no retry", async () => {
    setTelegram("query_id=1&hash=abc");
    const before = document.cookie;
    const fetchMock = mockSessionOnly(() =>
      jsonResponse({ code: "forbidden" }, 403),
    );

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("This app is misconfigured");
    // Not the generic line, and not the sign-out screen: a refusal is not a
    // logout and must not look like one.
    expect(errorScreen).not.toHaveTextContent("could not start");
    expect(screen.queryByTestId("open-in-telegram")).not.toBeInTheDocument();
    // No retry affordance at all — the same exchange is refused again.
    expect(
      screen.queryByRole("button", { name: /retry|try again/i }),
    ).toBeNull();
    // Exactly one exchange attempt, and the client wrote no cookie of its own.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(document.cookie).toBe(before);
    // The machine-readable code stays visible for support.
    expect(screen.getByTestId("bootstrap-error-code")).toHaveTextContent(
      "forbidden",
    );
  });

  it("selects the 413 line from the status when the body is not an envelope", async () => {
    setTelegram("query_id=1&hash=abc");
    const fetchMock = mockSessionOnly(
      () =>
        new Response("<html><body>413 Request Entity Too Large</body></html>", {
          status: 413,
          headers: { "content-type": "text/html" },
        }),
    );

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("That sign-in was too large");
    // The unparsable body collapses the *code* to the generic one; the copy is
    // still right because it reads the status, not the code.
    expect(screen.getByTestId("bootstrap-error-code")).toHaveTextContent(
      "error",
    );
    // initData is Telegram-supplied and cannot be shrunk: no second exchange.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still says too large when the 413 carries a bad_request envelope", async () => {
    setTelegram("query_id=1&hash=abc");
    mockSessionOnly(() => jsonResponse({ code: "bad_request" }, 413));

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("That sign-in was too large");
    expect(screen.getByTestId("bootstrap-error-code")).toHaveTextContent(
      "bad_request",
    );
  });

  it("explains a boot-time 429 rate_limited with its Retry-After wait", async () => {
    setTelegram("query_id=1&hash=abc");
    mockSessionOnly(
      () =>
        new Response(JSON.stringify({ code: "rate_limited" }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "7",
          },
        }),
    );

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("Too many requests");
    // The wait from the header, not the generic "reopen from Telegram" line.
    expect(errorScreen).toHaveTextContent(
      "Wait 7 seconds and reopen it from Telegram.",
    );
    expect(errorScreen).not.toHaveTextContent("The app could not start");
    expect(screen.getByTestId("bootstrap-error-code")).toHaveTextContent(
      "rate_limited",
    );
  });

  it("explains an invalid_session with the re-open action", async () => {
    setTelegram("query_id=1&hash=abc");
    mockSessionOnly(() => jsonResponse({ code: "invalid_session" }, 401));

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("Your session expired");
    expect(errorScreen).toHaveTextContent(
      "reopen it from Telegram to start a new session",
    );
    expect(errorScreen).not.toHaveTextContent("The app could not start");
    expect(screen.getByTestId("bootstrap-error-code")).toHaveTextContent(
      "invalid_session",
    );
  });

  it("keeps the generic line for a 400 bad_request", async () => {
    setTelegram("query_id=1&hash=abc");
    mockSessionOnly(() => jsonResponse({ code: "bad_request" }, 400));

    render(<Home />);

    const errorScreen = await screen.findByTestId("bootstrap-error");
    expect(errorScreen).toHaveTextContent("The app could not start");
    expect(errorScreen).not.toHaveTextContent("too large");
  });
});
