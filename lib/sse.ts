// lib/sse.ts — the pure Server-Sent Events frame parser (Task 11).
//
// docs/miniapp-api.md §5 defines the exact wire grammar:
//
//   event: <event-name>\n
//   data: <compact JSON object>\n
//   \n
//
// The stream is a sequence of those frames. This module is **pure** and
// **chunk-boundary safe** (Review Focus 1): the network delivers arbitrary byte
// chunks, so a frame — or even one multi-byte UTF-8 code point — can be split
// across two reads. `parseSseChunks` takes the newly decoded text plus the
// unconsumed remainder and returns the complete frames plus the new remainder.
//
// Byte decoding happens in the caller (`useChatStream`), which uses
// `TextDecoder({ stream: true })`; this module only ever sees decoded text.
// Splitting the buffer here on the `\n\n` delimiter is safe because the JSON
// encoder escapes newlines inside values, so a `\n\n` can never appear inside a
// frame (§5 "SSE streaming").

import type { StreamEvent } from "@/lib/types";

/** The frame delimiter: a blank line ends a frame (§5). */
const FRAME_DELIMITER = "\n\n";

/** Strips the `\r\n` form so a CRLF server still frames correctly. */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Reads the value after `event:`/`data:` — one optional leading space (§5). */
function fieldValue(line: string, prefix: string): string {
  const raw = line.slice(prefix.length);
  return raw.startsWith(" ") ? raw.slice(1) : raw;
}

/**
 * Maps one wire frame's `event:` name + parsed `data:` object onto the
 * `StreamEvent` union (docs/miniapp-api.md §5 event table). An unknown event
 * name, or a frame with no usable `event:`/`data:` pair, yields `null` (the
 * frame is ignored rather than throwing). The wire `status` frame also carries
 * a `phase` key; it is always `"tools"` so only `tools` is retained.
 */
function toStreamEvent(
  name: string | undefined,
  data: unknown,
): StreamEvent | null {
  if (!name || typeof data !== "object" || data === null) return null;
  const payload = data as Record<string, unknown>;

  switch (name) {
    case "reasoning":
      return { type: "reasoning", t: typeof payload.t === "string" ? payload.t : "" };
    case "tool_call":
      return {
        type: "tool_call",
        i: typeof payload.i === "number" ? payload.i : 0,
        name: typeof payload.name === "string" ? payload.name : "",
        a: typeof payload.a === "string" ? payload.a : "",
      };
    case "delta":
      return { type: "delta", t: typeof payload.t === "string" ? payload.t : "" };
    case "status":
      return {
        type: "status",
        tools: Array.isArray(payload.tools)
          ? payload.tools.filter((tool): tool is string => typeof tool === "string")
          : [],
      };
    case "notice":
      return { type: "notice", code: typeof payload.code === "string" ? payload.code : "" };
    case "error":
      return { type: "error", code: typeof payload.code === "string" ? payload.code : "" };
    case "done":
      return { type: "done", reply: typeof payload.reply === "string" ? payload.reply : "" };
    default:
      return null;
  }
}

/** Parses a single complete frame into a `StreamEvent`, or `null`. */
function parseFrame(frame: string): StreamEvent | null {
  let eventName: string | undefined;
  const dataLines: string[] = [];

  for (const line of frame.split("\n")) {
    // Keep-alive / comment lines start with `:` and carry no event.
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventName = fieldValue(line, "event:");
    } else if (line.startsWith("data:")) {
      // The SSE spec concatenates multiple `data:` lines with `\n`; the Ordo
      // grammar emits a single line, but joining is spec-correct either way.
      dataLines.push(fieldValue(line, "data:"));
    }
  }

  if (eventName === undefined || dataLines.length === 0) return null;

  let data: unknown;
  try {
    data = JSON.parse(dataLines.join("\n"));
  } catch {
    // A malformed frame must not take the whole stream down; skip it.
    return null;
  }

  return toStreamEvent(eventName, data);
}

/**
 * Feeds one decoded text chunk (plus the previous unconsumed remainder) into
 * the parser and returns the complete events plus the new remainder.
 *
 * The remainder always holds the trailing partial frame — everything after the
 * last `\n\n` — so the next call can complete it. A frame is only emitted once
 * its terminating blank line has arrived, which is why a terminal `done`/`error`
 * never fires early.
 */
export function parseSseChunks(
  chunk: string,
  buffer: string,
): { events: StreamEvent[]; buffer: string } {
  const combined = normalizeNewlines(buffer + chunk);
  const frames = combined.split(FRAME_DELIMITER);
  // The last element is the not-yet-terminated tail; keep it for the next call.
  const remainder = frames.pop() ?? "";

  const events: StreamEvent[] = [];
  for (const frame of frames) {
    const event = parseFrame(frame);
    if (event) events.push(event);
  }

  return { events, buffer: remainder };
}
