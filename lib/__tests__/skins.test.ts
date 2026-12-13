import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import Home from "@/app/page";
import { ChatThread } from "@/components/chat-thread";
import { SKINS } from "@/components/skins/registry";
import { SkinProvider } from "@/components/skins/skin-provider";
import { SkinThread } from "@/components/skins/skin-thread";
import { DEFAULT_SKIN, SKIN_NAMES, resolveSkin } from "@/lib/skins";
import type { ChatMessage } from "@/lib/types";

// The skin layer: resolution is one pure function, the registry maps a resolved
// name to a thread component, and the shell renders that thread at the single
// place the old `ChatThread` used to sit. These tests pin the resolution order
// and the "default must not fork" guarantee.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The four calls the ready shell makes on first open, all successful. */
function installReadyFetch(): void {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
    if (url === "/api/me")
      return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
    if (url === "/api/gate")
      return jsonResponse({ subscribed: true, channels: [] });
    if (url === "/api/conversations") return jsonResponse([]);
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

describe("resolveSkin", () => {
  it("uses the build env when nothing else is set", () => {
    expect(resolveSkin({ env: "beui" })).toBe("beui");
  });

  it("lets the cookie override the build env", () => {
    expect(resolveSkin({ env: "beui", cookie: "default" })).toBe("default");
  });

  it("ignores the query when preview is off", () => {
    expect(
      resolveSkin({ env: "default", cookie: "default", query: "beui" }),
    ).toBe("default");
  });

  it("lets the query win when preview is on", () => {
    expect(
      resolveSkin({
        env: "default",
        cookie: "default",
        query: "beui",
        previewEnabled: true,
      }),
    ).toBe("beui");
  });

  it("falls through unknown names at every level", () => {
    expect(resolveSkin({ env: "nope" })).toBe(DEFAULT_SKIN);
    expect(resolveSkin({ env: "nope", cookie: "nah" })).toBe(DEFAULT_SKIN);
    expect(
      resolveSkin({
        env: "nope",
        cookie: "nah",
        query: "what",
        previewEnabled: true,
      }),
    ).toBe(DEFAULT_SKIN);
    // An unknown query falls through to a valid lower source.
    expect(
      resolveSkin({
        env: "nope",
        cookie: "beui",
        query: "what",
        previewEnabled: true,
      }),
    ).toBe("beui");
  });

  it("defaults with empty everything", () => {
    expect(
      resolveSkin({ env: "", cookie: "", query: "", previewEnabled: false }),
    ).toBe("default");
    expect(resolveSkin({ env: null, cookie: null, query: null })).toBe(
      "default",
    );
  });

  it("publishes exactly the two supported names", () => {
    expect(SKIN_NAMES).toEqual(["default", "beui"]);
    expect(DEFAULT_SKIN).toBe("default");
  });
});

describe("skin registry", () => {
  it("keeps the default thread as the existing ChatThread component", () => {
    // Identity, not equality: an accidental re-wrap/fork fails here.
    expect(SKINS.default.Thread).toBe(ChatThread);
  });
});

describe("the shell's skin wiring", { timeout: 15_000 }, () => {
  it("renders the default skin by default", async () => {
    setTelegram("auth_date=1&hash=abc");
    installReadyFetch();

    render(createElement(Home));

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
    expect(screen.queryByTestId("beui-skin-placeholder")).toBeNull();
  });

  it("renders the real beui thread when preview resolves ?skin=beui", async () => {
    setTelegram("auth_date=1&hash=abc");
    installReadyFetch();
    const skin = resolveSkin({ previewEnabled: true, query: "beui" });

    render(
      createElement(
        SkinProvider as ComponentType<{ skin: typeof skin }>,
        { skin },
        createElement(Home),
      ),
    );

    // The lazy beUI loadable resolves to the real skin (not the Task 1
    // placeholder): its message-scroller is the `chat-thread` root.
    expect(await screen.findByTestId("chat-thread")).toBeInTheDocument();
    expect(
      document.querySelector('[data-slot="message-scroller"]'),
    ).not.toBeNull();
    expect(screen.queryByTestId("beui-skin-placeholder")).toBeNull();
  });
});

describe("the skin thread contract", () => {
  it("passes the existing ChatThread props through unchanged", () => {
    const messages: ChatMessage[] = [];

    render(
      createElement(SkinThread, {
        messages,
        liveTools: [],
        streaming: false,
        conversationId: "c_1",
      }),
    );

    expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
  });
});
