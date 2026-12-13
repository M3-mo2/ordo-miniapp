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

import type { StreamEvent, ToolDisplay } from "@/lib/types";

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

/** A wire field as a string, defaulting to `""` rather than throwing. */
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A wire field as a finite number, defaulting to `0`. */
function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A wire field as a boolean (only a literal `true` is true). */
function asBoolean(value: unknown): boolean {
  return value === true;
}

/**
 * A failed file tool's machine code from a `tool_result` payload. The wire has
 * carried it as a plain `error` string (and, defensively, as `{ code }` or the
 * aliases below); an absent value means a normal result.
 */
function toToolErrorCode(payload: Record<string, unknown>): string | undefined {
  const raw = payload.error ?? payload.code ?? payload.error_code;
  if (typeof raw === "string" && raw !== "") return raw;
  if (typeof raw === "object" && raw !== null) {
    const code = (raw as Record<string, unknown>).code;
    if (typeof code === "string" && code !== "") return code;
  }
  return undefined;
}

/**
 * Coerces a `tool_result.display` payload into a `ToolDisplay` (docs §5
 * "Structured tool results"). Missing fields default rather than throwing,
 * matching the other events. An unknown/absent `action` (or a missing object)
 * yields `undefined`, so the client keeps its generic card — exactly what the
 * contract promises when the server omits `display`.
 */
function toToolDisplay(raw: unknown): ToolDisplay | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const d = raw as Record<string, unknown>;
  // `language` is a Shiki/Streamdown id; unknown reads as plain text.
  const filename = asString(d.filename);
  const language = asString(d.language) || "text";

  switch (d.action) {
    case "create":
      return {
        action: "create",
        filename,
        language,
        content: asString(d.content),
        chars: asNumber(d.chars),
        lines: asNumber(d.lines),
        truncated: asBoolean(d.truncated),
      };
    case "edit":
      return {
        action: "edit",
        filename,
        language,
        old_string: asString(d.old_string),
        new_string: asString(d.new_string),
        replace_all: asBoolean(d.replace_all),
        start_line: asNumber(d.start_line),
        occurrences: asNumber(d.occurrences),
        preview: asString(d.preview),
        truncated: asBoolean(d.truncated),
      };
    case "read":
      return {
        action: "read",
        filename,
        language,
        content: asString(d.content),
        start_line: asNumber(d.start_line),
        end_line: asNumber(d.end_line),
        total_lines: asNumber(d.total_lines),
        truncated: asBoolean(d.truncated),
      };
    default:
      return undefined;
  }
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
    case "turn":
    case "turn_started":
    case "turn_info": {
      // The turn id can be a top-level string field (`turn_id` in the contract)
      // or nested under `turn`. Accept the documented shape plus the obvious
      // aliases so a contract spelling change cannot silently disable re-attach.
      const nested =
        typeof payload.turn === "object" && payload.turn !== null
          ? (payload.turn as Record<string, unknown>)
          : undefined;
      const candidates = [
        payload.turn_id,
        payload.turnId,
        payload.id,
        payload.turn,
        nested?.id,
        nested?.turn_id,
        nested?.turnId,
      ];
      const turnId = candidates.find(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      return turnId ? { type: "turn", turnId } : null;
    }
    case "reasoning":
      return { type: "reasoning", t: typeof payload.t === "string" ? payload.t : "" };
    case "tool_call":
      return {
        type: "tool_call",
        i: typeof payload.i === "number" ? payload.i : 0,
        name: typeof payload.name === "string" ? payload.name : "",
        a: typeof payload.a === "string" ? payload.a : "",
      };
    case "tool_delta":
      // docs §5 "Live tool calls": the already-decoded text of a file tool's
      // streaming argument. `t` is real, un-escaped characters.
      return {
        type: "tool_delta",
        i: typeof payload.i === "number" ? payload.i : 0,
        name: typeof payload.name === "string" ? payload.name : "",
        f: typeof payload.f === "string" ? payload.f : "",
        t: typeof payload.t === "string" ? payload.t : "",
      };
    case "tool_result": {
      // docs §5 "Structured tool results": the settled rich card, emitted just
      // before the result's `## Tool:` section. `display` may be absent (a
      // non-file tool, a skipped call, or a failure); a failure's machine code
      // rides along so the card can lead with a human sentence.
      const error = toToolErrorCode(payload);
      return {
        type: "tool_result",
        i: typeof payload.i === "number" ? payload.i : 0,
        name: typeof payload.name === "string" ? payload.name : "",
        display: toToolDisplay(payload.display),
        ...(error ? { error } : {}),
      };
    }
    case "delta":
      return { type: "delta", t: typeof payload.t === "string" ? payload.t : "" };
    case "status":
      return {
        type: "status",
        tools: Array.isArray(payload.tools)
          ? payload.tools.filter((tool): tool is string => typeof tool === "string")
          : [],
      };
    case "attachment":
      // Metadata only (docs/miniapp-api.md §5 "Attachments"): the bytes are
      // fetched separately from the files route. Missing fields default rather
      // than throwing, matching the other events.
      return {
        type: "attachment",
        filename: typeof payload.filename === "string" ? payload.filename : "",
        size: typeof payload.size === "number" ? payload.size : 0,
        zipped: payload.zipped === true,
        count: typeof payload.count === "number" ? payload.count : 1,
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
