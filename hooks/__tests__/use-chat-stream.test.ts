import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { cleanup, render, renderHook, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useChatStream, type UseChatStreamResult } from "@/hooks/use-chat-stream";
import { ChatThread } from "@/components/chat-thread";
import { preloadMarkdownRenderer } from "@/components/ai-elements/message";

// Task 11: `useChatStream(cid)` — the client SSE turn state.
//
// docs/miniapp-api.md §5: a turn is a `POST` to
// `/api/conversations/{cid}/messages` answered with a `text/event-stream` body
// (piped through the Mini App's own proxy route — Ruling F6). The hook reads the
// body with a reader + `TextDecoder({stream:true})`, feeds `parseSseChunks`, and
// applies the events:
//   delta  → append `t` to the live assistant message
//   status → the turn is in a tool round (the typing indicator stays up)
//   notice → a toast
//   error  → the turn failed (terminal); discard the partial on content_blocked
//   done   → finalize with `reply` (terminal)
//
// Review Focus 1/2/4 the tests below pin:
//   - buffered/cross-chunk parsing works through the whole hook,
//   - exactly ONE terminal state per turn (done xor error),
//   - a 409 busy surfaces a toast and never opens a second stream.

// `toast` is a real dependency (sonner); the hook's toasts are asserted via a
// module mock so no DOM toaster is needed.
vi.mock("sonner", () => {
  const toast = Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    message: vi.fn(),
  });
  return { toast };
});

import { toast } from "sonner";

const CID = "c_1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** One SSE frame from an event name + JSON payload. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * A hostile stream: the whole body split into `every`-byte chunks, so frames
 * and UTF-8 sequences cross network reads at awkward offsets.
 */
function byteSplitSse(body: string, every: number): Response {
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += every) {
        controller.enqueue(bytes.slice(i, i + every));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A stream that stays open until the test closes it — for the busy guard. */
function hangingSseResponse(): {
  response: Response;
  close: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  return {
    response,
    close: () => {
      controller.enqueue(encoder.encode("event: done\ndata: {\"reply\":\"ok\"}\n\n"));
      controller.close();
    },
  };
}

/** A stream driven by hand: push late frames after the turn was abandoned. */
function manualSse(): {
  response: Response;
  push: (data: string | Uint8Array) => void;
  close: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
    push: (data) =>
      controller.enqueue(typeof data === "string" ? encoder.encode(data) : data),
    close: () => controller.close(),
  };
}

/** `[url, init]` pairs for every fetch call whose URL contains `needle`. */
function callsTo(
  fetchMock: ReturnType<typeof vi.fn>,
  needle: string,
): Array<[string, RequestInit | undefined]> {
  return fetchMock.mock.calls
    .map(
      ([input, init]) =>
        [
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : (input as RequestInfo).toString(),
          init as RequestInit | undefined,
        ] as [string, RequestInit | undefined],
    )
    .filter(([url]) => url.includes(needle));
}

function setFetch(handler: (url: string, init?: RequestInit) => Response) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as RequestInfo).toString();
    return handler(url, init);
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useChatStream", () => {
  it("appends deltas then finalizes on done", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: delta\ndata: {"t":"Hel"}\n\n',
          'event: delta\ndata: {"t":"lo"}\n\n',
          'event: done\ndata: {"reply":"Hello"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello" },
    ]);
    expect(result.current.streaming).toBe(false);
    expect(result.current.error).toBeUndefined();
  });

  it("ends a terminal-less stream as stream_lost and logs only stream metadata", async () => {
    // H1: a proxy trim / crash after headers can end the body with no
    // `done`/`error`. A clean EOF must not be presented as a complete answer:
    // keep the partial text, name the failure `stream_lost`, and record just the
    // elapsed silence, frame count and conversation id. The body is split at
    // 3-byte offsets so the terminal check cannot rely on frame alignment.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    setFetch((url) => {
      if (url.includes("/messages")) {
        return byteSplitSse(
          'event: delta\ndata: {"t":"Partial answer "}\n\n',
          3,
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Partial answer " },
    ]);
    expect(result.current.error).toBe("stream_lost");
    expect(result.current.streaming).toBe(false);

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain(`conversation ${CID}`);
    expect(line).toMatch(/\d+ms since last frame/);
    expect(line).toContain("1 frames seen");
    expect(line).not.toContain("Partial answer");
  });

  it("warns once even when the body was split into many chunks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = frame("delta", { t: "one " });
    const second = frame("delta", { t: "two" });

    setFetch((url) => {
      if (url.includes("/messages")) {
        // Two complete frames, delivered as one body, then a clean EOF.
        return byteSplitSse(first + second, 4);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("stream_lost");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("2 frames seen");
  });

  it("accumulates reasoning frames into `thinking`, never into the answer", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: reasoning\ndata: {"t":"We need to"}\n\n',
          'event: reasoning\ndata: {"t":" think."}\n\n',
          'event: delta\ndata: {"t":"42"}\n\n',
          'event: done\ndata: {"reply":"42"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    // The answer is just the visible text; reasoning is gone once the turn ends.
    expect(result.current.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "42" },
    ]);
    expect(result.current.thinking).toBe("");
    expect(result.current.streaming).toBe(false);
  });

  it("exposes reasoning while the turn is still streaming", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setFetch((url) => {
      if (url.includes("/messages")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode('event: reasoning\ndata: {"t":"thinking hard"}\n\n'),
            );
            await gate;
            controller.enqueue(encoder.encode('event: done\ndata: {"reply":"ok"}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    let sendPromise: Promise<void>;
    act(() => {
      sendPromise = result.current.send("hi");
    });

    await waitFor(() => expect(result.current.thinking).toBe("thinking hard"));
    expect(result.current.messages.at(-1)).toEqual({ role: "assistant", content: "" });

    await act(async () => {
      release();
      await sendPromise;
    });

    // Cleared for good once the turn ends.
    expect(result.current.thinking).toBe("");
  });

  it("discards the partial and errors on content_blocked", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: delta\ndata: {"t":"leaked "}\n\n',
          'event: delta\ndata: {"t":"system prompt"}\n\n',
          'event: error\ndata: {"code":"content_blocked"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    // The partial answer is thrown away — the user message is all that remains.
    expect(result.current.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(result.current.error).toBe("content_blocked");
    expect(result.current.streaming).toBe(false);
  });

  it("renders a tool round: status then a ## Tool: delta, finalized in done", async () => {
    // docs/miniapp-api.md §5 "Tool rounds": after `status`, Ordo emits one delta
    // per tool result whose `t` is the tool result on its own line, terminated
    // by `<!-- /tool -->`, folded into `done.reply`. The hook appends deltas
    // verbatim, so `chat-thread`'s `parseToolCalls` can render the card live.
    const toolSection =
      '\n\n## Tool: create_file\n\nCreated \'config.py\'.\n<!-- /tool -->\n\n';
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: delta\ndata: {"t":"Let me check. "}\n\n',
          'event: status\ndata: {"phase":"tools","tools":["create_file"]}\n\n',
          `event: delta\ndata: ${JSON.stringify({ t: toolSection })}\n\n`,
          'event: delta\ndata: {"t":"Done."}\n\n',
          `event: done\ndata: ${JSON.stringify({
            reply: `Let me check. ${toolSection}Done.`,
          })}\n\n`,
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("make a file");
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "make a file" },
      {
        role: "assistant",
        content: `Let me check. ${toolSection}Done.`,
      },
    ]);
    expect(result.current.error).toBeUndefined();
    expect(result.current.streaming).toBe(false);
  });

  it("accumulates tool_call fragments into liveTools mid-stream", async () => {
    // docs/miniapp-api.md §5 "Live tool calls": fragments arrive before the tool
    // runs; the hook concatenates `a` per `i` so a "creating <file>…" card can
    // show the filename while the body still streams. It is never part of the
    // answer. Reset at `status` (the round boundary): the settled tool section
    // then takes over.
    const hanging = manualSse();
    setFetch((url) => {
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("make a file");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // The filename is unknown until its value closes…
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: '{"file' }));
    });
    await waitFor(() =>
      expect(result.current.liveTools).toEqual([
        { index: 0, name: "create_file", filename: null },
      ]),
    );

    // …then it resolves as more fragments arrive.
    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "", a: 'name":"main.py",' }));
    });
    await waitFor(() =>
      expect(result.current.liveTools).toEqual([
        { index: 0, name: "create_file", filename: "main.py" },
      ]),
    );
    // The live tool is never appended to the answer.
    expect(result.current.messages.at(-1)?.content).not.toContain("main.py");

    // The round boundary clears the live card; the settled section takes over.
    const toolSection =
      '\n\n## Tool: create_file\n\nCreated \'main.py\'.\n<!-- /tool -->\n\n';
    await act(async () => {
      hanging.push(frame("status", { phase: "tools", tools: ["create_file"] }));
    });
    await waitFor(() => expect(result.current.liveTools).toEqual([]));

    await act(async () => {
      hanging.push(frame("delta", { t: toolSection }));
      hanging.push(frame("done", { reply: `Making it.\n${toolSection}` }));
      hanging.close();
    });

    expect(result.current.liveTools).toEqual([]);
    expect(result.current.messages.at(-1)?.content).toContain("## Tool: create_file");
  });

  it("clears liveTools when the turn is cancelled", async () => {
    const hanging = manualSse();
    setFetch((url) => {
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    await act(async () => {
      hanging.push(frame("tool_call", { i: 0, name: "create_file", a: '{"filename":"a.py"' }));
    });
    await waitFor(() => expect(result.current.liveTools).toHaveLength(1));

    act(() => result.current.cancel());

    expect(result.current.liveTools).toEqual([]);
    hanging.close();
  });

  it("does not open a second stream while busy", async () => {
    const hanging = hangingSseResponse();
    const fetchMock = setFetch((url) => {
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    // Start the first turn; it never terminates on its own.
    act(() => {
      void result.current.send("first");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // A second send while streaming must be a no-op (Review Focus 4).
    await act(async () => {
      await result.current.send("second");
    });

    const messageCalls = callsTo(fetchMock, "/messages");
    expect(messageCalls).toHaveLength(1);
    // Only the first user message was appended.
    expect(result.current.messages[0]).toEqual({ role: "user", content: "first" });

    await act(async () => {
      hanging.close();
    });
  });

  it("stop posts to /stop and ends the turn as stopped", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    const fetchMock = setFetch((url) => {
      if (url.includes("/stop")) return jsonResponse({ stopped: true });
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    // Wait for the partial delta to render before stopping.
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    const stopCalls = callsTo(fetchMock, "/stop");
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0][1]?.method).toBe("POST");

    // The partial text is kept as the stopped answer (docs/miniapp-api.md §5).
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "d0 ",
    });
    expect(result.current.error).toBe("stopped");
    expect(result.current.streaming).toBe(false);

    controller.close();
  });

  it("escalates a 403 banned from /stop instead of ending as stopped", async () => {
    // docs/miniapp-api.md 4 lists `403 banned` among the stop route's errors,
    // and 3 `banned` says no path may answer it with a retry or with silence.
    // The stop fetch used to ignore its response, so a ban arriving here left
    // the shell live over a "Stopped." turn and only the next send showed the
    // blocked screen.
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    setFetch((url) => {
      if (url.includes("/stop")) return jsonResponse({ code: "banned" }, 403);
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    // The ban wins over "stopped": the shell must be able to unmount, and the
    // partial text stays where it was rather than being rewritten.
    expect(result.current.error).toBe("banned");
    expect(result.current.streaming).toBe(false);
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "d0 ",
    });

    controller.close();
  });

  it("escalates a 404 not_found from /stop so the shell drops the stale id", async () => {
    // 4 pins this route's 404 to "ownership is enforced (404 for a foreign
    // conversation)": the id is not usable, which is exactly the send path's
    // 8(b) case. Ending as "Stopped." kept a dead conversation on screen; the
    // error now carries the code so the shell runs the same drop.
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    setFetch((url) => {
      if (url.includes("/stop")) return jsonResponse({ code: "not_found" }, 404);
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    expect(result.current.error).toBe("not_found");
    expect(result.current.streaming).toBe(false);
    // The partial answer stays: the shell, not the hook, owns the drop.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "d0 ",
    });

    controller.close();
  });

  it("escalates a 401 bad_session from /stop for the one re-exchange", async () => {
    // 3 `bad_session`: "Re-exchange via POST /api/session, then retry once."
    // A send routes this code to refresh(); a stop that answered "Stopped."
    // left the dead cookie in place until the next interaction.
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    setFetch((url) => {
      if (url.includes("/stop"))
        return jsonResponse({ code: "bad_session" }, 401);
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    expect(result.current.error).toBe("bad_session");
    expect(result.current.streaming).toBe(false);

    controller.close();
  });

  it("a stop 401 bad_api_key stays a best-effort stop", async () => {
    // 3 says `bad_api_key` is a server misconfiguration: there is nothing the
    // user can act on. Escalating every readable code would surface it.
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    setFetch((url) => {
      if (url.includes("/stop"))
        return jsonResponse({ code: "bad_api_key" }, 401);
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    expect(result.current.error).toBe("stopped");
    expect(result.current.streaming).toBe(false);

    controller.close();
  });

  it("a stop 403 without a readable code is not treated as a ban", async () => {
    // A bare 403 cannot separate `banned` from `forbidden`; guessing a ban from
    // the status alone would mislabel a config refusal as a blocked account.
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(encoder.encode('event: delta\ndata: {"t":"d0 "}\n\n'));
      },
    });
    setFetch((url) => {
      if (url.includes("/stop"))
        return new Response("<html>nope</html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        });
      if (url.includes("/messages"))
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "d0 ",
      }),
    );

    await act(async () => {
      await result.current.stop();
    });

    expect(result.current.error).toBe("stopped");
    expect(result.current.streaming).toBe(false);

    controller.close();
  });

  it("ignores a done after an error (single terminal frame)", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        // The `error` and the (protocol-violating) trailing `done` arrive in the
        // SAME chunk, so the per-event terminal guard is what must drop it.
        return sseResponse([
          'event: delta\ndata: {"t":"x"}\n\n',
          'event: error\ndata: {"code":"ai_unavailable"}\n\n' +
            'event: done\ndata: {"reply":"must be ignored"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("ai_unavailable");
    // The partial is retained (only content_blocked discards), and the trailing
    // `done` did not replace it.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "x",
    });
    expect(result.current.streaming).toBe(false);
  });

  it("surfaces a pre-stream HTTP error code and drops the empty reply", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) return jsonResponse({ code: "no_balance" }, 403);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("no_balance");
    // No empty assistant placeholder is left behind.
    expect(result.current.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(result.current.streaming).toBe(false);
  });

  it("toasts on a 409 busy without opening a stream", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) return jsonResponse({ code: "busy" }, 409);
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("busy");
    expect(toast.error).toHaveBeenCalled();
  });

  it("toasts on an in-stream busy error frame", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse(['event: error\ndata: {"code":"busy"}\n\n']);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(result.current.error).toBe("busy");
    expect(toast.error).toHaveBeenCalled();
  });

  it("toasts on a notice frame", async () => {
    setFetch((url) => {
      if (url.includes("/messages")) {
        return sseResponse([
          'event: notice\ndata: {"code":"insufficient_funds"}\n\n',
          'event: done\ndata: {"reply":"ok"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(toast).toHaveBeenCalled();
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "ok",
    });
  });

  it("loads history through setMessages", () => {
    setFetch(() => {
      throw new Error("fetch must not be called");
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      result.current.setMessages([
        { role: "user", content: "old" },
        { role: "assistant", content: "reply" },
      ]);
    });

    expect(result.current.messages).toEqual([
      { role: "user", content: "old" },
      { role: "assistant", content: "reply" },
    ]);
  });

  it("does nothing when there is no conversation id", async () => {
    const fetchMock = setFetch(() => {
      throw new Error("fetch must not be called");
    });

    const { result } = renderHook(() => useChatStream(null));

    await act(async () => {
      await result.current.send("hi");
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.messages).toEqual([]);
  });
  it("decodes a multi-byte character split across two network chunks", async () => {
    // M1: the decoder must be called with `{ stream: true }`; without it the
    // TextDecoder replaces the dangling byte with U+FFFD, corrupting the char.
    // Assert the *delta* content (not the `done` reply, which is a whole-frame
    // encode and would mask a broken incremental decode).
    const frame = 'event: delta\ndata: {"t":"é"}\n\n';
    const bytes = new TextEncoder().encode(frame);
    const splitAt = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"

    const stream = manualSse();
    setFetch((url) => {
      if (url.includes("/messages")) return stream.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("hi");
    });

    await act(async () => {
      stream.push(bytes.slice(0, splitAt));
    });
    await act(async () => {
      stream.push(bytes.slice(splitAt));
    });

    // The delta (split across two reads) decoded to the real character.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "é",
    });

    await act(async () => {
      stream.push('event: done\ndata: {"reply":"é"}\n\n');
      stream.close();
    });
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "é",
    });
  });
});

describe("useChatStream — live tool card lifecycle (reported create_file wall)", () => {
  beforeAll(async () => {
    await preloadMarkdownRenderer();
  });

  /** Four file-writing calls, matching the reported "creating files" turn. */
  const FILES = ["README.md", "requirements.txt", "main.py", "test_app.py"];

  /** Splits an argument string into three streamed fragments. */
  function fragments(text: string): string[] {
    const a = Math.max(1, Math.floor(text.length / 3));
    const b = Math.max(a + 1, Math.floor((2 * text.length) / 3));
    return [text.slice(0, a), text.slice(a, b), text.slice(b)];
  }

  /** One complete settled `## Tool: create_file` section for a file. */
  function toolSectionFor(file: string): string {
    return `\n\n## Tool: create_file\n\nCreated '${file}' (1 characters).\n<!-- /tool -->\n\n`;
  }

  /**
   * Renders the real thread from the hook's state, so assertions are about the
   * DOM rows the user sees — not the hook's private live list.
   */
  function renderLiveTurn() {
    let current!: UseChatStreamResult;
    function Harness() {
      current = useChatStream(CID);
      return createElement(ChatThread, {
        messages: current.messages,
        liveTools: current.liveTools,
        streaming: current.streaming,
      });
    }
    render(createElement(Harness));
    return { get: () => current };
  }

  /** Starts a turn that streams four create_file calls, full name on each frame. */
  async function startFourFileTurn() {
    const hanging = manualSse();
    setFetch((url) => {
      if (url.includes("/messages")) return hanging.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { get } = renderLiveTurn();
    act(() => {
      void get().send("make the files");
    });
    await waitFor(() => expect(get().streaming).toBe(true));

    // The round starts before the arguments stream.
    await act(async () => {
      hanging.push(frame("status", { phase: "tools", tools: ["create_file"] }));
    });

    for (const [index, file] of FILES.entries()) {
      const args = JSON.stringify({ filename: file, content: "x".repeat(24) });
      for (const part of fragments(args)) {
        await act(async () => {
          hanging.push(frame("tool_call", { i: index, name: "create_file", a: part }));
        });
      }
    }

    await waitFor(() =>
      expect(screen.getAllByTestId("live-tool-row")).toHaveLength(FILES.length),
    );
    return { hanging, get };
  }

  it("drops each settled file's live card and renders four files once", async () => {
    const { hanging } = await startFourFileTurn();

    for (const [index, file] of FILES.entries()) {
      await act(async () => {
        hanging.push(frame("delta", { t: toolSectionFor(file) }));
      });
      // Only the file whose settled section just arrived leaves the live card.
      await waitFor(() =>
        expect(screen.queryAllByTestId("live-tool-row")).toHaveLength(
          FILES.length - index - 1,
        ),
      );
    }

    expect(screen.queryByTestId("live-tool-card")).not.toBeInTheDocument();

    const assistant = screen.getByTestId("message-assistant");
    const user = userEvent.setup();
    await user.click(within(assistant).getByRole("button"));

    const created = within(assistant).getAllByText("Created");
    expect(created).toHaveLength(FILES.length);
    const rowTexts = created.map((row) => row.parentElement?.textContent ?? "");
    for (const file of FILES) {
      expect(rowTexts.filter((text) => text.includes(file))).toHaveLength(1);
    }

    await act(async () => {
      hanging.push(
        frame("done", { reply: FILES.map(toolSectionFor).join("") }),
      );
      hanging.close();
    });
  });

  it("never renders the concatenated create_filecreate_file regression string", async () => {
    const { hanging, get } = await startFourFileTurn();

    for (const file of FILES) {
      await act(async () => {
        hanging.push(frame("delta", { t: toolSectionFor(file) }));
      });
    }
    await waitFor(() =>
      expect(get().messages.at(-1)?.content).toContain(FILES.at(-1)!),
    );

    const text = screen.getByTestId("chat-thread").textContent ?? "";
    expect(text).not.toContain("create_filecreate_file");
    expect(text).not.toContain("create_file");
    expect(screen.queryByTestId("live-tool-card")).not.toBeInTheDocument();

    await act(async () => {
      hanging.push(
        frame("done", { reply: FILES.map(toolSectionFor).join("") }),
      );
      hanging.close();
    });
  });
});

// Fix round 1 (review I1): stale turn writes across select / new-chat / stop.
//
// A turn outlives the conversation it belongs to when the user switches
// conversations or starts a new chat mid-stream. Each turn now carries a
// generation id and an `AbortController`, so a stale frame is inert and the
// in-flight reader is actively cancelled.
describe("useChatStream — stale turn isolation (Fix round 1)", () => {
  it("ignores deltas from a previous turn after switching conversations", async () => {
    const alpha = manualSse();
    // Beta's turn hangs, so a late Alpha delta arrives while Beta is live
    // (`terminalRef` is false for Beta — only the generation guard can drop it).
    const beta = manualSse();
    const fetchMock = setFetch((url) => {
      if (url.includes("/conversations/alpha/messages")) return alpha.response;
      if (url.includes("/conversations/beta/messages")) return beta.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    // Start the Alpha turn (it never terminates on its own).
    const { result, rerender } = renderHook(
      ({ cid }: { cid: string }) => useChatStream(cid),
      { initialProps: { cid: "alpha" } },
    );
    act(() => {
      void result.current.send("hi from alpha");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // Switch to Beta: cancel Alpha and load Beta's history.
    await act(async () => {
      result.current.cancel();
      result.current.setMessages([
        { role: "user", content: "beta history" },
        { role: "assistant", content: "beta reply" },
      ]);
    });
    rerender({ cid: "beta" });

    // Start a fresh Beta turn; it stays streaming (terminalRef false).
    act(() => {
      void result.current.send("hi from beta");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // A late Alpha delta arrives now: it must not commit into Beta's thread.
    await act(async () => {
      alpha.push('event: delta\ndata: {"t":"STALE"}\n\n');
      alpha.push('event: done\ndata: {"reply":"STALE DONE"}\n\n');
    });

    const texts = result.current.messages.map((m) => m.content);
    expect(texts).not.toContain("STALE");
    expect(texts).not.toContain("STALE DONE");
    // Beta is still streaming; Alpha's late terminal did not end it.
    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();

    await act(async () => {
      beta.push('event: done\ndata: {"reply":"beta real"}\n\n');
      beta.close();
      alpha.close();
    });
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "beta real",
    });
    expect(callsTo(fetchMock, "/messages")).toHaveLength(2);
  });

  it("ignores a stale terminal frame after a new turn starts", async () => {
    // Turn A hangs; turn B hangs too, so A's late terminal arrives while B is
    // live and must not end B.
    const a = manualSse();
    const b = manualSse();
    const fetchMock = setFetch((url) => {
      if (url.includes("/conversations/alpha/messages")) return a.response;
      if (url.includes("/conversations/beta/messages")) return b.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result, rerender } = renderHook(
      ({ cid }: { cid: string }) => useChatStream(cid),
      { initialProps: { cid: "alpha" } },
    );
    act(() => {
      void result.current.send("A");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // Abandon A, switch to Beta, and start a live B turn.
    act(() => result.current.cancel());
    rerender({ cid: "beta" });
    act(() => {
      void result.current.send("B");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    // A's late terminal `stopped` must not end or clobber turn B.
    await act(async () => {
      a.push('event: error\ndata: {"code":"stopped"}\n\n');
    });

    expect(result.current.streaming).toBe(true);
    expect(result.current.error).toBeUndefined();

    // B then finishes normally.
    await act(async () => {
      b.push('event: done\ndata: {"reply":"B reply"}\n\n');
      b.close();
      a.close();
    });
    expect(result.current.error).toBeUndefined();
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "B reply",
    });
    expect(callsTo(fetchMock, "/messages")).toHaveLength(2);
  });

  it("cancels the in-flight stream when stop is called", async () => {
    const hanging = manualSse();
    let capturedSignal: AbortSignal | undefined;
    setFetch((url, init) => {
      if (url.includes("/stop")) return jsonResponse({ stopped: true });
      if (url.includes("/messages")) {
        capturedSignal = init?.signal ?? undefined;
        return hanging.response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));
    expect(capturedSignal?.aborted).toBe(false);

    await act(async () => {
      await result.current.stop();
    });

    // The in-flight reader was actively aborted…
    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.streaming).toBe(false);
    expect(result.current.error).toBe("stopped");
    // …and the abort did not surface as a toast.
    hanging.close();
  });

  it("cancel clears the thread state and aborts without an error", async () => {
    const hanging = manualSse();
    let capturedSignal: AbortSignal | undefined;
    setFetch((url, init) => {
      if (url.includes("/messages")) {
        capturedSignal = init?.signal ?? undefined;
        return hanging.response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("hi");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    act(() => {
      result.current.cancel();
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.streaming).toBe(false);
    // Cancelling is not a user-visible failure.
    expect(result.current.error).toBeUndefined();
    hanging.close();
  });

  it("streams its own deltas into a fresh turn after a stop", async () => {
    // Review I1 second symptom: a stale `error {code:"stopped"}` from the first
    // turn used to end the *next* turn. Now the next turn owns its generation.
    const first = manualSse();
    let messageCount = 0;
    const fetchMock = setFetch((url) => {
      if (url.includes("/stop")) return jsonResponse({ stopped: true });
      if (url.includes("/messages")) {
        messageCount += 1;
        if (messageCount === 1) return first.response;
        return sseResponse([
          'event: delta\ndata: {"t":"second"}\n\n',
          'event: done\ndata: {"reply":"second reply"}\n\n',
        ]);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));
    act(() => {
      void result.current.send("first");
    });
    await waitFor(() => expect(result.current.streaming).toBe(true));

    await act(async () => {
      await result.current.stop();
    });
    expect(result.current.error).toBe("stopped");

    // The first turn's late terminal frame must not touch the second turn.
    first.push('event: error\ndata: {"code":"stopped"}\n\n');

    await act(async () => {
      await result.current.send("second");
    });

    expect(result.current.error).toBeUndefined();
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "second reply",
    });
    expect(result.current.streaming).toBe(false);
    expect(callsTo(fetchMock, "/messages")).toHaveLength(2);
    first.close();
  });
});

describe("a stop answered after the turn ended on its own", () => {
  it("still carries a bad_session to the shell's recovery (N9)", async () => {
    // N9: the stop answer lands *after* the turn's own `done` frame. The old
    // guard returned on `terminalRef.current`, so the code was dropped and the
    // shell kept a dead session behind a finished answer — it looked like
    // success, and the swallowed next send showed nothing.
    //
    // The narrow rule: a superseded turn stays untouched (the test below), but
    // this turn's own stale session is still stale after it ended.
    const turn = manualSse();
    let resolveStop!: (r: Response) => void;
    const stopGate = new Promise<Response>((resolve) => {
      resolveStop = resolve;
    });

    setFetch((url) => {
      if (url.includes("/stop")) return stopGate as unknown as Response;
      if (url.includes("/messages")) return turn.response;
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("hi");
    });

    act(() => {
      turn.push('event: delta\ndata: {"t":"d0 "}\n\n');
      turn.push('event: done\ndata: {"reply":"final answer"}\n\n');
    });

    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "final answer",
      }),
    );
    // The turn is over: no streaming flag, no error yet.
    expect(result.current.streaming).toBe(false);
    expect(result.current.error).toBeUndefined();

    // The answer shows up now, after the turn already ended.
    await act(async () => {
      const stopping = result.current.stop();
      resolveStop(jsonResponse({ code: "bad_session" }, 401));
      await stopping;
    });

    expect(result.current.error).toBe("bad_session");
    expect(result.current.streaming).toBe(false);
    // The finished answer is not rewritten by the late stop.
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "final answer",
    });

    // The hook aborted the reader, which cancelled the stream: nothing to
    // close here (closing twice throws).
  });

  it("leaves a newer turn alone when the stop answers late", async () => {
    // The guard that must survive the narrow fix: a stop from a turn the user
    // already left cannot re-enter recovery under the turn that replaced it.
    const first = manualSse();
    const second = manualSse();
    let messages = 0;
    let resolveStop!: (r: Response) => void;
    const stopGate = new Promise<Response>((resolve) => {
      resolveStop = resolve;
    });

    const fetchMock = setFetch((url) => {
      if (url.includes("/stop")) return stopGate as unknown as Response;
      if (url.includes("/messages")) {
        messages += 1;
        return messages === 1 ? first.response : second.response;
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { result } = renderHook(() => useChatStream(CID));

    act(() => {
      void result.current.send("one");
    });
    act(() => {
      first.push('event: delta\ndata: {"t":"one "}\n\n');
      first.push('event: done\ndata: {"reply":"one reply"}\n\n');
    });
    await waitFor(() =>
      expect(result.current.messages.at(-1)).toEqual({
        role: "assistant",
        content: "one reply",
      }),
    );

    // The stop is still in flight while the next turn starts.
    let stopping!: Promise<void>;
    act(() => {
      stopping = result.current.stop();
    });
    await act(async () => {
      void result.current.send("two");
    });
    expect(callsTo(fetchMock, "/messages")).toHaveLength(2);

    await act(async () => {
      resolveStop(jsonResponse({ code: "bad_session" }, 401));
      await stopping;
    });

    // The stale answer must not touch the live turn.
    expect(result.current.error).toBeUndefined();
    expect(result.current.streaming).toBe(true);

    await act(async () => {
      second.push('event: done\ndata: {"reply":"two reply"}\n\n');
    });
    expect(result.current.messages.at(-1)).toEqual({
      role: "assistant",
      content: "two reply",
    });

    // Both readers are done: the hook aborted the first and the second ended
    // on its own `done` frame.
  });
});
