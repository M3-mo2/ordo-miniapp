import { describe, expect, it } from "vitest";
import { parseSseChunks } from "@/lib/sse";
import type { StreamEvent } from "@/lib/types";

// Task 11: the pure SSE frame parser.
//
// docs/miniapp-api.md §5 gives the exact wire grammar:
//
//   event: <event-name>\n
//   data: <compact JSON object>\n
//   \n
//
// The parser is **chunk-boundary safe** (Review Focus 1): a frame — or even a
// single multi-byte UTF-8 character — can arrive split across two network
// reads. `parseSseChunks(chunk, buffer)` takes the newly decoded text plus the
// unconsumed remainder and returns the complete events plus the new remainder.
//
// The multi-byte test deliberately exercises the *decode+parse* path: "é" is
// two UTF-8 bytes, and we feed those bytes through two `TextDecoder({
// stream:true })` calls, exactly as the hook does — so a decoder that dropped
// the dangling byte would fail here too.

function collect(events: StreamEvent[]): StreamEvent[] {
  return events;
}

describe("parseSseChunks", () => {
  it("parses two frames delivered in one chunk", () => {
    const chunk =
      'event: delta\ndata: {"t":"Hello "}\n\n' +
      'event: delta\ndata: {"t":"world"}\n\n';

    const { events, buffer } = parseSseChunks(chunk, "");

    expect(events).toEqual([
      { type: "delta", t: "Hello " },
      { type: "delta", t: "world" },
    ]);
    expect(buffer).toBe("");
  });

  it("reassembles a frame split across chunks", () => {
    const full =
      'event: delta\ndata: {"t":"Hello "}\n\n' +
      'event: done\ndata: {"reply":"Hello world"}\n\n';

    // Split mid-JSON, mid-frame — no `\n\n` boundary in either half.
    const first = full.slice(0, 22);
    const second = full.slice(22);

    const step1 = parseSseChunks(first, "");
    expect(step1.events).toEqual([]);
    expect(step1.buffer).toBe(first);

    const step2 = parseSseChunks(second, step1.buffer);
    expect(step2.events).toEqual([
      { type: "delta", t: "Hello " },
      { type: "done", reply: "Hello world" },
    ]);
    expect(step2.buffer).toBe("");
  });

  it("reassembles a multi-byte character split across chunks", () => {
    const frame = 'event: delta\ndata: {"t":"é"}\n\n';
    const bytes = new TextEncoder().encode(frame);

    // Split so the two UTF-8 bytes of "é" (0xC3 0xA9) land in different chunks.
    const firstByte = bytes.indexOf(0xc3);
    expect(firstByte).toBeGreaterThan(0);
    const splitAt = firstByte + 1; // between the two bytes of "é"

    const decoder = new TextDecoder();

    const partA = decoder.decode(bytes.slice(0, splitAt), { stream: true });
    const step1 = parseSseChunks(partA, "");
    // The frame is incomplete: nothing emitted, and the dangling half-character
    // must survive in the buffer.
    expect(step1.events).toEqual([]);

    const partB = decoder.decode(bytes.slice(splitAt), { stream: true });
    const step2 = parseSseChunks(partB, step1.buffer);

    expect(step2.events).toEqual([{ type: "delta", t: "é" }]);
    expect(step2.buffer).toBe("");
  });

  it("ignores keep-alive/no-op lines", () => {
    const chunk =
      ": keep-alive\n\n" +
      "\n" +
      'event: delta\ndata: {"t":"hi"}\n\n' +
      ":another comment\n\n";

    const { events, buffer } = parseSseChunks(chunk, "");

    expect(events).toEqual([{ type: "delta", t: "hi" }]);
    expect(buffer).toBe("");
  });

  it("maps every wire event name onto the StreamEvent union", () => {
    const chunk =
      'event: reasoning\ndata: {"t":"thinking"}\n\n' +
      'event: tool_call\ndata: {"i":0,"name":"create_file","a":"{\\"file"}\n\n' +
      'event: status\ndata: {"phase":"tools","tools":["web_search","read_file"]}\n\n' +
      'event: notice\ndata: {"code":"insufficient_funds"}\n\n' +
      'event: error\ndata: {"code":"content_blocked"}\n\n' +
      'event: done\ndata: {"reply":"final"}\n\n';

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([
      { type: "reasoning", t: "thinking" },
      { type: "tool_call", i: 0, name: "create_file", a: '{"file' },
      { type: "status", tools: ["web_search", "read_file"] },
      { type: "notice", code: "insufficient_funds" },
      { type: "error", code: "content_blocked" },
      { type: "done", reply: "final" },
    ]);
  });

  it("parses a tool_delta frame with its decoded text", () => {
    // docs §5 "Live tool calls": `t` is the already-un-escaped code.
    const chunk =
      'event: tool_delta\ndata: {"i":0,"name":"create_file","f":"content","t":"def add(a, b):\\n"}\n\n';

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([
      { type: "tool_delta", i: 0, name: "create_file", f: "content", t: "def add(a, b):\n" },
    ]);
  });

  it("defaults a tool_delta's missing fields rather than throwing", () => {
    const chunk = "event: tool_delta\ndata: {}\n\n";
    const { events } = parseSseChunks(chunk, "");
    expect(events).toEqual([{ type: "tool_delta", i: 0, name: "", f: "", t: "" }]);
  });

  it("parses an attachment bundle frame", () => {
    // docs/miniapp-api.md §5: 3+ produced files arrive as one zipped bundle,
    // now named per-turn-unique (`files-<token>.zip`) and treated as opaque.
    const chunk =
      'event: attachment\ndata: {"filename":"files-a1b2c3.zip","size":12288,"zipped":true,"count":3}\n\n';

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([
      { type: "attachment", filename: "files-a1b2c3.zip", size: 12288, zipped: true, count: 3 },
    ]);
  });

  it("defaults an attachment's missing fields rather than throwing", () => {
    const chunk = "event: attachment\ndata: {}\n\n";

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([
      { type: "attachment", filename: "", size: 0, zipped: false, count: 1 },
    ]);
  });

  it("defaults a tool_call's missing fields rather than throwing", () => {
    const chunk = "event: tool_call\ndata: {}\n\n";

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([{ type: "tool_call", i: 0, name: "", a: "" }]);
  });

  it("keeps an unterminated terminal frame in the buffer until its delimiter arrives", () => {
    // The terminal frame's `\n\n` has not arrived yet: the parser must not emit
    // it early (a caller keys its "turn ended" logic off the emitted frame).
    const partial = 'event: done\ndata: {"reply":"Hello world"}\n';

    const step1 = parseSseChunks(partial, "");
    expect(step1.events).toEqual([]);

    const step2 = parseSseChunks("\n", step1.buffer);
    expect(step2.events).toEqual([{ type: "done", reply: "Hello world" }]);
    expect(step2.buffer).toBe("");
  });

  it("drops a malformed frame's data rather than throwing", () => {
    const chunk =
      'event: delta\ndata: {"t":not json}\n\n' +
      'event: delta\ndata: {"t":"ok"}\n\n';

    const { events } = parseSseChunks(chunk, "");

    // The bad frame is skipped; a later good frame still parses.
    expect(collect(events)).toEqual([{ type: "delta", t: "ok" }]);
  });

  it("ignores a data-only frame with no event name", () => {
    const chunk = 'data: {"t":"orphan"}\n\n' + 'event: done\ndata: {"reply":"ok"}\n\n';

    const { events } = parseSseChunks(chunk, "");

    expect(events).toEqual([{ type: "done", reply: "ok" }]);
  });
});

describe("tool_result display", () => {
  /** The single parsed `tool_result` event's display. */
  function displayFrom(data: unknown) {
    const chunk = `event: tool_result\ndata: ${JSON.stringify(data)}\n\n`;
    const [event] = parseSseChunks(chunk, "").events;
    if (event.type !== "tool_result") throw new Error("not a tool_result");
    return event.display;
  }

  it("parses a create display", () => {
    expect(
      displayFrom({
        i: 0,
        name: "create_file",
        display: {
          action: "create",
          filename: "main.py",
          language: "python",
          content: "x = 1\n",
          chars: 6,
          lines: 1,
          truncated: false,
        },
      }),
    ).toEqual({
      action: "create",
      filename: "main.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    });
  });

  it("parses an edit display", () => {
    expect(
      displayFrom({
        i: 0,
        name: "edit_file",
        display: {
          action: "edit",
          filename: "main.py",
          language: "python",
          old_string: "return a - b",
          new_string: "return a + b",
          replace_all: false,
          start_line: 12,
          occurrences: 1,
          preview: "12: ...",
          truncated: false,
        },
      }),
    ).toEqual({
      action: "edit",
      filename: "main.py",
      language: "python",
      old_string: "return a - b",
      new_string: "return a + b",
      replace_all: false,
      start_line: 12,
      occurrences: 1,
      preview: "12: ...",
      truncated: false,
    });
  });

  it("parses a read display", () => {
    expect(
      displayFrom({
        i: 0,
        name: "read_file",
        display: {
          action: "read",
          filename: "main.py",
          language: "python",
          content: "import os\n",
          start_line: 1,
          end_line: 1,
          total_lines: 240,
          truncated: true,
        },
      }),
    ).toEqual({
      action: "read",
      filename: "main.py",
      language: "python",
      content: "import os\n",
      start_line: 1,
      end_line: 1,
      total_lines: 240,
      truncated: true,
    });
  });

  it("omits the display when the frame has none (non-file tool)", () => {
    const chunk = 'event: tool_result\ndata: {"i":0,"name":"web_search"}\n\n';
    const [event] = parseSseChunks(chunk, "").events;
    expect(event).toEqual({ type: "tool_result", i: 0, name: "web_search", display: undefined });
  });

  it("omits the display for an unknown action rather than throwing", () => {
    expect(displayFrom({ i: 0, name: "x", display: { action: "bogus" } })).toBeUndefined();
  });

  it("coerces missing display fields and defaults an unknown language to text", () => {
    expect(displayFrom({ i: 0, name: "create_file", display: { action: "create" } })).toEqual({
      action: "create",
      filename: "",
      language: "text",
      content: "",
      chars: 0,
      lines: 0,
      truncated: false,
    });
  });
});
