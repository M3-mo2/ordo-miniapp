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
