import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "@/app/page";
import type { Conversation } from "@/lib/types";

// Task 11 (Rulings F2/F3): the `ready` chat shell wiring in `app/page.tsx`.
//
// `app/__tests__/bootstrap.test.tsx` proves the shell *renders*; this test
// proves the two behaviors Ruling F3 assigns to Task 11:
//   - selecting a conversation loads its history into the thread
//     (`GET /api/conversations/{cid}` → `detail.messages`),
//   - "+ new" creates a conversation (`POST /api/conversations`) and switches
//     to its empty thread.
//
// Everything goes through the Mini App's own routes (Ruling F5).

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setTelegram(initData: string): void {
  window.Telegram = { WebApp: { initData } };
}

/** A promise with an externally-callable `resolve`, for controlled responses. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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
    throw new Error(`unexpected fetch: ${url}`);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

// A test that blows its timeout is not cancelled: vitest only rejects the
// test's own promise, and its body keeps running (`await`-ed work still
// completes). Every test here renders into the same document, so a stale
// body's next `user.click` lands in whatever tree is mounted *now* — and a
// click on "+ new" bumps the selection generation in `app/page.tsx`, which
// discards the running test's in-flight history load. That is the "Unable to
// find [data-testid=\"message-user\"]" failure seen on a loaded box, and it is
// a leak from a *timed-out* test, not a race in the shell: test 4 passes alone
// and after a green sibling, and only fails behind a timed-out one. Late
// rejections from such a body are already swallowed by vitest, so the one
// channel left to cut is this DOM interaction: a click or type from a finished
// test parks forever instead of acting.
let runId = 0;

/** `userEvent.setup()` that stops acting as soon as its test has ended. */
function makeUser() {
  const mine = runId;
  const base = userEvent.setup();
  const park = () => new Promise<void>(() => {});
  return {
    click: (element: Element) =>
      runId === mine ? base.click(element) : park(),
    type: (element: Element, text: string) =>
      runId === mine ? base.type(element, text) : park(),
  };
}

beforeEach(() => {
  runId += 1;
});

afterEach(() => {
  // The test just finished (or timed out): its user object is inert from here.
  runId += 1;
  cleanup();
  vi.restoreAllMocks();
  delete window.Telegram;
});

// 15s per test, not vitest's 5s: under full-suite + concurrent-run load these
// tests took up to 1.8s here (4-way CPU contention) and up to 4.4x their own
// baseline, and a swapped-out box stalls them for seconds. Each assertion keeps
// its own bound (findBy/waitFor), so this only bounds a genuinely hung test.
describe("ready chat shell", { timeout: 15_000 }, () => {
  it("renders the top bar, thread and composer", async () => {
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch(() => undefined);

    render(<Home />);

    expect(await screen.findByTestId("chat-shell")).toBeInTheDocument();
    expect(screen.getByTestId("top-bar")).toHaveTextContent("$2.50");
    expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
    expect(screen.getByTestId("composer")).toBeInTheDocument();
  });

  it("loads a conversation's history when it is selected", async () => {
    const user = makeUser();
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({
          meta: CONVERSATIONS[1],
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
          ],
        });
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Open the sidebar and select the older conversation.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]); // newest-first: rows[1] is c_old

    expect(await screen.findByTestId("message-user")).toHaveTextContent("hi");
    expect(screen.getByTestId("message-assistant")).toHaveTextContent("hello");
    // The title updates to the selected conversation.
    expect(screen.getByTestId("top-bar")).toHaveTextContent("Morning notes");
  });

  it("restores the download list from a conversation's stored history", async () => {
    // The reported bug: the attachment list vanished on reload/switch/reopen.
    // The server now persists `attachments` on the assistant message, so
    // loading history renders the same list the live turn showed.
    const user = userEvent.setup();
    setTelegram("auth_date=1&hash=abc");
    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_old") {
        return jsonResponse({
          meta: CONVERSATIONS[1],
          messages: [
            { role: "user", content: "make a file" },
            {
              role: "assistant",
              content: "Created it.",
              attachments: [
                { filename: "main.py", size: 812, zipped: false, count: 1 },
              ],
            },
          ],
        });
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    await user.click(screen.getByRole("button", { name: /conversations/i }));
    const rows = await screen.findAllByTestId("sidebar-conversation");
    await user.click(rows[1]); // newest-first: rows[1] is c_old

    const list = await screen.findByTestId("attachment-list");
    expect(list).toHaveTextContent("main.py");
    expect(list).toHaveTextContent("812 B");
  });

  it("creates a conversation, switches to it, and clears the thread on new chat", async () => {
    const user = makeUser();
    setTelegram("auth_date=1&hash=abc");
    const created: Conversation = {
      id: "c_fresh",
      title: "Fresh chat",
      created_at: "2026-10-21T13:00:00Z",
      updated_at: "2026-10-21T13:00:00Z",
      message_count: 0,
    };
    const fetchMock = mockReadyFetch((url, init) => {
      if (url === "/api/conversations" && init?.method === "POST") {
        return jsonResponse(created, 201);
      }
      if (url === "/api/conversations/c_old") {
        return jsonResponse({
          meta: CONVERSATIONS[1],
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello" },
          ],
        });
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Select the older conversation first so the sheet has history to clear.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[1]);
    expect(await screen.findByTestId("message-user")).toHaveTextContent("hi");
    expect(screen.getByTestId("top-bar")).toHaveTextContent("Morning notes");

    // "+ new" creates a conversation and switches the shell to it.
    await user.click(screen.getByRole("button", { name: /new chat/i }));

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === "POST",
      );
      expect(posts.length).toBeGreaterThanOrEqual(1);
    });
    // The title switched to the created conversation and the thread is empty.
    await waitFor(() =>
      expect(screen.getByTestId("top-bar")).toHaveTextContent("Fresh chat"),
    );
    expect(screen.queryByTestId("message-user")).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-assistant")).not.toBeInTheDocument();
  });

  // Fix round 2: a slow history load for a no-longer-selected conversation must
  // not overwrite the thread of the conversation selected after it.
  it("drops a stale history response when conversations are switched quickly", async () => {
    const user = makeUser();
    setTelegram("auth_date=1&hash=abc");

    const slowBeta = deferred<Response>();

    // Re-mock with a hanging Beta response.
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/conversations/c_new")
          return slowBeta.promise as unknown as Response;
        if (url === "/api/conversations/c_old")
          return jsonResponse({
            meta: CONVERSATIONS[1],
            messages: [{ role: "user", content: "gamma history" }],
          });
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations")
          return jsonResponse(CONVERSATIONS);
        void init;
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Select Beta (its GET hangs), then immediately Gamma (fast).
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[1]);

    // Gamma's history renders.
    expect(await screen.findByTestId("message-user")).toHaveTextContent(
      "gamma history",
    );

    // Now release Beta's late response — it must be dropped.
    slowBeta.resolve(
      jsonResponse({
        meta: CONVERSATIONS[0],
        messages: [{ role: "user", content: "beta history LATE" }],
      }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("message-user")).toHaveTextContent(
        "gamma history",
      ),
    );
    expect(screen.queryByText("beta history LATE")).not.toBeInTheDocument();
    // The title still reflects the current (Gamma) conversation.
    expect(screen.getByTestId("top-bar")).toHaveTextContent("Morning notes");
  });

  // Fix round 2 (M2): a `404 not_found` from a send drops the stale id per
  // §8(b) — no generic failure alert — and the thread is cleared.
  it("drops a stale conversation on not_found without a generic alert", async () => {
    const user = makeUser();
    setTelegram("auth_date=1&hash=abc");

    let listVersion = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/session") return jsonResponse({ user: { id: 1 } });
        if (url === "/api/me")
          return jsonResponse({ balance_cents: 250, balance_usd: 2.5 });
        if (url === "/api/gate")
          return jsonResponse({ subscribed: true, channels: [] });
        if (url === "/api/conversations" && init?.method !== "POST") {
          listVersion += 1;
          // After the stale id is dropped, the refreshed list is empty.
          return jsonResponse(listVersion === 1 ? CONVERSATIONS : []);
        }
        if (url === "/api/conversations/c_new") {
          return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
        }
        if (url === "/api/conversations/c_new/messages") {
          return jsonResponse({ code: "not_found" }, 404);
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Select Beta and send: the send 404s with not_found.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "hi{Enter}");

    // The list was refreshed, the thread was cleared, and no generic alert is
    // shown (the `not_found` path is handled, not surfaced).
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          ([input, init]) =>
            String(input) === "/api/conversations" &&
            (init as RequestInit | undefined)?.method !== "POST",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByTestId("message-user")).not.toBeInTheDocument(),
    );
  });

  // Fix round 1 (review I1): switching conversations mid-stream must not let a
  // late frame from the old conversation commit into the new thread.
  it("ignores a late delta from the previous conversation after switching", async () => {
    const user = makeUser();
    setTelegram("auth_date=1&hash=abc");

    // A hand-driven Beta stream, so a frame can arrive after the switch.
    let betaController!: ReadableStreamDefaultController<Uint8Array>;
    const betaStream = new ReadableStream<Uint8Array>({
      start(c) {
        betaController = c;
      },
    });

    mockReadyFetch((url) => {
      if (url === "/api/conversations/c_new/messages") {
        return new Response(betaStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url === "/api/conversations/c_old") {
        return jsonResponse({
          meta: CONVERSATIONS[1],
          messages: [{ role: "user", content: "alpha history" }],
        });
      }
      if (url === "/api/conversations/c_new") {
        return jsonResponse({ meta: CONVERSATIONS[0], messages: [] });
      }
      return undefined;
    });

    render(<Home />);
    await screen.findByTestId("chat-shell");

    // Select Beta (newest) and send a turn; its stream hangs.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[0]);
    await user.type(screen.getByRole("textbox"), "hello beta{Enter}");
    await waitFor(() =>
      expect(screen.queryByTestId("typing-indicator")).toBeInTheDocument(),
    );

    // Switch to Alpha: its history loads, the Beta turn is cancelled.
    await user.click(screen.getByRole("button", { name: /conversations/i }));
    await user.click((await screen.findAllByTestId("sidebar-conversation"))[1]);

    expect(await screen.findByTestId("message-user")).toHaveTextContent(
      "alpha history",
    );

    // The late Beta delta must be inert.
    betaController.enqueue(
      new TextEncoder().encode('event: delta\ndata: {"t":"STALE"}\n\n'),
    );
    betaController.close();

    await waitFor(() =>
      expect(screen.getByTestId("message-user")).toHaveTextContent(
        "alpha history",
      ),
    );
    expect(screen.queryByText("STALE")).not.toBeInTheDocument();
    expect(screen.getByTestId("top-bar")).toHaveTextContent("Morning notes");
  });
});
