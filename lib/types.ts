// Shared Ordo API types.
//
// These types are a hand-maintained local mirror of the contract in
// `docs/miniapp-api.md` (see also `docs/miniapp-dev-guide.md`). They are
// intentionally *not* imported from the Ordo repository: the Mini App must be
// buildable and testable from the contract alone (AGENTS.md, Ruling F1). If the
// contract changes, update these by hand.

// docs/miniapp-api.md §3 "Error envelope" — every HTTP error response carries
// `{ "code": "<machine-readable code>" }`. The table there lists the fifteen
// codes Ordo itself defines. Three more are Mini-App-local and documented in
// the same section: `invalid_session` (401, the cookie is not even the shape of
// a token), `too_many_uploads` (429) and `rate_limited` (429). They live in
// this tuple because `OrdoError` and the error envelope share one type; Ordo
// never sends them.
export const API_ERROR_CODES = [
  "bad_api_key",
  "bad_request",
  "bad_initdata",
  "bad_session",
  "banned",
  "not_subscribed",
  "no_balance",
  "busy",
  "empty_text",
  "not_found",
  "no_file",
  "file_too_large",
  "bad_upload",
  "unsupported_file_type",
  "error",
  "invalid_session",
  "too_many_uploads",
  "rate_limited",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

// docs/miniapp-api.md §3 "Mini-App-local refusals" — the two codes this app's
// own routes answer with that are *refusals*, not failures: the request was
// refused either before it reached Ordo (`forbidden`, 403) or before its body
// was parsed (`unsupported_media_type`, 415). They are deliberately absent from
// `API_ERROR_CODES`, whose leading fifteen entries mirror Ordo's contract. The
// other three local codes (`invalid_session`, `too_many_uploads`,
// `rate_limited`) *are* in that tuple, because `OrdoError` and the error
// envelope share one type; Ordo never sends them.
//
// Two consequences the UI must honour: a refusal is never "try again" (the same
// request is refused again), and it never clears the session cookie, so it must
// not look like a logout. `lib/refusal.ts` holds the only user-facing copy for
// these codes.
export const MINI_APP_REFUSAL_CODES = [
  "forbidden",
  "unsupported_media_type",
] as const;

export type MiniAppRefusalCode = (typeof MINI_APP_REFUSAL_CODES)[number];

/**
 * A non-2xx response from the Ordo API, built from the `{ "code": ... }`
 * envelope (docs/miniapp-api.md §3).
 *
 * `payload` is the parsed response body when there was one — for
 * `not_subscribed` it carries the `channels` array so the gate screen can be
 * rendered without a second request. `channels` appears only on
 * `not_subscribed`.
 */
export class OrdoError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly payload?: unknown;

  constructor(code: ApiErrorCode, status: number, payload?: unknown) {
    super(`Ordo API error: ${code} (HTTP ${status})`);
    this.name = "OrdoError";
    this.code = code;
    this.status = status;
    this.payload = payload;
  }
}

// docs/miniapp-api.md §4 `GET /api/conversations` (and §7 "Conversations") —
// the conversation meta object returned everywhere a conversation appears.
export type Conversation = {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count: number;
};

// docs/miniapp-api.md §4 `GET /api/conversations/{cid}` — one file referenced by
// a stored message. `filename` is the name served by the files route; the rest
// of the object is Ordo's metadata and stays opaque here because the Mini App
// does not render it (docs/miniapp-api.md §4 "attachments").
export type ChatAttachment = {
  filename: string;
  [key: string]: unknown;
};

/**
 * One file the turn produced, from an `attachment` SSE frame
 * (docs/miniapp-api.md §5 "Attachments"). Metadata only — the bytes come from
 * `GET /api/conversations/{cid}/files/{filename}` (§4), proxied by the Mini
 * App's own route.
 *
 * `zipped` marks the 3+-file bundle (a per-turn-unique `files-<token>.zip`);
 * `count` is how many agent files the frame represents (1 for an as-is file, N
 * for the bundle). The same payloads are **persisted on the assistant message**
 * and returned by `GET /api/conversations/{cid}` (§4), so the download list
 * survives a reload, a conversation switch, and reopening days later. Treat the
 * bundle `filename` as opaque — never construct it.
 *
 * `size`/`zipped`/`count` are optional because older stored messages and the
 * upload chips only carry `filename`; an `attachment` frame always supplies all
 * four.
 */
export type Attachment = {
  /** The bare workspace name to download (the bundle is `files-<token>.zip`). */
  filename: string;
  /** The file's size in bytes (an `attachment` frame always sends it). */
  size?: number;
  /** True for the bundle containing every produced file. */
  zipped?: boolean;
  /** How many agent files this frame represents (1, or N for the bundle). */
  count?: number;
};

// docs/miniapp-api.md §4 `GET /api/conversations/{cid}` — `messages[i]` is a
// stored OpenAI-style message dict, e.g. `{ "role": "user", "content": "hi" }`.
// An assistant message may also carry `attachments` (files it produced, or the
// uploaded file it worked on); a message without them renders as before.
//
// `attachments` carries the files the turn produced (the same payloads the live
// `attachment` frames carried); the server stores it on the assistant message
// and omits the key entirely when no files were produced (never `[]`), so the
// finished reply can offer its downloads after a reload as well as live.
//
// `tools` carries the structured display for each folded `## Tool:` section, in
// the same order (§4 "Structured tool results"), mirroring the live
// `tool_result` frames. The server omits the key when the message folded no tool
// rows (never `[]`), so a reload renders the same rich cards the live turn did.
export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  attachments?: Attachment[];
  tools?: ToolResult[];
};

// docs/miniapp-api.md §4 `GET /api/conversations/{cid}` — `{ meta, messages }`.
export type ConversationDetail = {
  meta: Conversation;
  messages: ChatMessage[];
};

// docs/miniapp-api.md §4 `GET /api/gate` (and `POST /api/gate/check`, same
// shape). `channels` lists only the pending targets.
export type GateChannel = {
  target: string;
  title: string;
  url: string;
};

export type GateState = {
  subscribed: boolean;
  channels: GateChannel[];
};

// docs/miniapp-api.md §4 `GET /api/me` — `balance_usd` is `balance_cents / 100`.
export type Balance = {
  balance_cents: number;
  balance_usd: number;
};

// docs/miniapp-api.md §5 "Structured tool results" — the `display` object a
// `tool_result` frame (and a history `tools[]` entry) carries for a rich card.
// It is discriminated by `action`:
//   create — a file's full contents (syntax-highlighted code block)
//   edit   — a before/after diff (`old_string` vs `new_string`)
//   read   — a file's contents (raw text, no `N: ` prefixes) with a line range
// All of it is UI-only: never in `done.reply`, guards, or billing.
export type ToolDisplayCreate = {
  action: "create";
  filename: string;
  language: string;
  content: string;
  chars: number;
  lines: number;
  truncated: boolean;
};

export type ToolDisplayEdit = {
  action: "edit";
  filename: string;
  language: string;
  old_string: string;
  new_string: string;
  replace_all: boolean;
  start_line: number;
  occurrences: number;
  preview: string;
  truncated: boolean;
};

export type ToolDisplayRead = {
  action: "read";
  filename: string;
  language: string;
  content: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  truncated: boolean;
};

export type ToolDisplay = ToolDisplayCreate | ToolDisplayEdit | ToolDisplayRead;

// docs/miniapp-api.md §4 `GET /api/conversations/{cid}` — one entry of an
// assistant message's `tools[]` array: the structured display for a folded
// `## Tool:` section. `tools[k]` corresponds to the **k-th** section in that
// message's `content` (same order, same count). An entry whose row had no rich
// display (a non-file tool, an error) has `name` only — keep the generic card.
export type ToolResult = {
  name: string;
  display?: ToolDisplay;
  /**
   * The machine code of a failed file tool (`invalid_filename`, `not_found`,
   * `too_large`, `permission_denied`, `unknown`), when the `tool_result` event
   * carried one. The card turns it into a human sentence and keeps the raw text
   * in a details disclosure.
   */
  error?: string;
};

// docs/miniapp-api.md §5 "SSE streaming" — the parsed event shapes produced by
// the frame grammar. This mirrors the event table there:
//   reasoning `{"t": "<thinking chunk>"}`
//   tool_call `{"i": <int>, "name": "<tool>", "a": "<args fragment>"}` — a live
//           fragment of a tool call's streamed arguments, emitted BEFORE the
//           tool runs. Concatenate `a` per `i` to reconstruct the arguments.
//           Transient UI only: never part of `done.reply` or history. See §5
//           "Live tool calls".
//   tool_delta `{"i": <int>, "name": "<tool>", "f": "<field>", "t": "<text>"}` —
//           a **decoded** fragment of a file tool's streaming argument (the code
//           as written). Concatenate `t` per `i`; never part of the reply. Emitted
//           only for `create_file`/`edit_file`. See §5 "Live tool calls".
//   delta  `{"t": "<text chunk>"}`
//   status `{"phase": "tools", "tools": [...]}` (`phase` is always `"tools"`,
//           so only the tool names are carried)
//   tool_result `{"i": <int>, "name": "<tool>", "display": {...}}` — the settled,
//           structured result of one tool, emitted immediately before its
//           `## Tool:` section `delta`. `display` is absent when there is no rich
//           card. UI-only; the same `display` is persisted and returned as
//           `tools[]` by §4. See §5 "Structured tool results".
//   attachment `{"filename": "<name>", "size": <int>, "zipped": <bool>,
//           "count": <int>}` — a file the turn produced, offered for download.
//           Metadata only; emitted immediately BEFORE the terminal `done` on a
//           clean-success turn. Never part of `done.reply`, guards, or billing.
//           The same payloads are persisted on the assistant message (§4), so
//           the list also renders from history. See §5 "Attachments".
//   notice `{"code": "insufficient_funds"}` (only code today)
//   error  `{"code": "<code>"}` — one of busy, ai_unavailable, error,
//           empty_reply, content_blocked, stopped (NOT ApiErrorCode values)
//   done   `{"reply": "<full final reply>"}`
//   turn / turn_started — the first frame carrying the server-assigned turn id
//           (`turn_id` in the contract; older/future spellings are tolerated), so
//           a dropped stream can re-attach with
//           `GET .../turns/{turn_id}/stream` instead of throwing the turn away.
//   reasoning `{"t": "<thinking chunk>"}` — the model's hidden chain-of-thought,
//           streamed live BEFORE the visible answer. Transient UI only: it is
//           never part of `done.reply` and never stored in history. Optional
//           (non-reasoning providers emit none). See §5 "Reasoning / thinking".
export type StreamEvent =
  | { type: "turn"; turnId: string }
  | { type: "reasoning"; t: string }
  | { type: "tool_call"; i: number; name: string; a: string }
  | { type: "tool_delta"; i: number; name: string; f: string; t: string }
  | { type: "tool_result"; i: number; name: string; display?: ToolDisplay; error?: string }
  | { type: "delta"; t: string }
  | { type: "status"; tools: string[] }
  | { type: "attachment"; filename: string; size: number; zipped: boolean; count: number }
  | { type: "notice"; code: string }
  | { type: "error"; code: string }
  | { type: "done"; reply: string };
