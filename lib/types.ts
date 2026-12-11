// Shared Ordo API types.
//
// These types are a hand-maintained local mirror of the contract in
// `docs/miniapp-api.md` (see also `docs/miniapp-dev-guide.md`). They are
// intentionally *not* imported from the Ordo repository: the Mini App must be
// buildable and testable from the contract alone (AGENTS.md, Ruling F1). If the
// contract changes, update these by hand.

// docs/miniapp-api.md §3 "Error envelope" — every HTTP error response carries
// `{ "code": "<machine-readable code>" }`. The table there lists exactly these
// fifteen codes. Kept as a runtime tuple so the union and the runtime check
// cannot drift ("single source of truth for the code list").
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
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

// docs/miniapp-api.md §3 "Mini-App-local refusals" — the two codes this app's
// own routes answer with that are *refusals*, not failures: the request was
// refused either before it reached Ordo (`forbidden`, 403) or before its body
// was parsed (`unsupported_media_type`, 415). They are deliberately absent from
// `API_ERROR_CODES`, which mirrors Ordo's fifteen-code contract.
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

// docs/miniapp-api.md §4 `GET /api/conversations/{cid}` — `messages[i]` is a
// stored OpenAI-style message dict, e.g. `{ "role": "user", "content": "hi" }`.
// An assistant message may also carry `attachments` (files it produced, or the
// uploaded file it worked on); a message without them renders as before.
export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  attachments?: ChatAttachment[];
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

// docs/miniapp-api.md §5 "SSE streaming" — the parsed event shapes produced by
// the frame grammar. This mirrors the event table there:
//   reasoning `{"t": "<thinking chunk>"}`
//   tool_call `{"i": <int>, "name": "<tool>", "a": "<args fragment>"}` — a live
//           fragment of a tool call's streamed arguments, emitted BEFORE the
//           tool runs. Concatenate `a` per `i` to reconstruct the arguments.
//           Transient UI only: never part of `done.reply` or history. See §5
//           "Live tool calls".
//   delta  `{"t": "<text chunk>"}`
//   status `{"phase": "tools", "tools": [...]}` (`phase` is always `"tools"`,
//           so only the tool names are carried)
//   notice `{"code": "insufficient_funds"}` (only code today)
//   error  `{"code": "<code>"}` — one of busy, ai_unavailable, error,
//           empty_reply, content_blocked, stopped (NOT ApiErrorCode values)
//   done   `{"reply": "<full final reply>"}`
//   reasoning `{"t": "<thinking chunk>"}` — the model's hidden chain-of-thought,
//           streamed live BEFORE the visible answer. Transient UI only: it is
//           never part of `done.reply` and never stored in history. Optional
//           (non-reasoning providers emit none). See §5 "Reasoning / thinking".
export type StreamEvent =
  | { type: "reasoning"; t: string }
  | { type: "tool_call"; i: number; name: string; a: string }
  | { type: "delta"; t: string }
  | { type: "status"; tools: string[] }
  | { type: "notice"; code: string }
  | { type: "error"; code: string }
  | { type: "done"; reply: string };
