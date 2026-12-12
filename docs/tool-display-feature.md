# Tool display — live code + structured tool cards (backend handoff)

> **Audience:** Ordo Mini App engineers.
> **Source of truth:** the Ordo repo. The authoritative client contract is
> `docs/miniapp-api.md` (§5 "Live tool calls" / "Structured tool results" / "Tool
> rounds", §4 `tools[]`). This file is the *handoff*: what changed, why, and what
> to build.
>
> **Status:** the Ordo backend is implemented and verified. Nothing in the Mini
> App has changed yet — this is the spec for your update.

## The problem

Today a tool call shows the **raw model-facing result prose** in the card — e.g.
`Created 'main.py' (2450 characters), saved it in this conversation's workspace
and delivered it to the user.` That text exists so the *model* can continue; it
is not what the user wants to see. The user wants the **code**.

## What the user should see

- While `create_file`/`edit_file` runs: the **code being written**, streaming live
  inside the tool card.
- When settled / after reload:
  - `create_file` → the file's code (syntax-highlighted),
  - `edit_file` → the before/after edit (a diff),
  - `read_file` → the file's contents (line numbers),
  - any other tool → keep the existing lightweight card.

## What the backend now sends

Four things are new. All are **additive and backward compatible** — a client that
ignores them keeps working exactly as today.

### 1. Live decoded code → `tool_delta` (SSE)

While the model writes a file tool's arguments, alongside the existing `tool_call`
frames (raw JSON fragments) the server now also emits `tool_delta` frames with
the **already-decoded** text:

```
event: tool_delta
data: {"i":0,"name":"create_file","f":"content","t":"def add(a, b):\n"}
```

- `f` = `"content"` (`create_file`) or `"new_string"` (`edit_file`).
- `t` = real, un-escaped characters (newlines/quotes decoded).
- **Concatenate `t` per `i` and render it.** Do **not** parse `tool_call.a`'s
  partial JSON — that is exactly what this event saves you from.
- Only those two tools emit it. It is never reply text.

### 2. Structured settled result → `tool_result` (SSE)

Once per tool result, immediately **before** the existing `## Tool:` section
`delta`:

```
event: tool_result
data: {"i":0,"name":"create_file","display":{"action":"create", ...}}
```

`display.action` is `"create"` / `"edit"` / `"read"`. Shapes:

```jsonc
// create_file
{ "action":"create","filename":"main.py","language":"python",
  "content":"...","chars":2450,"lines":84,"truncated":false }

// edit_file  (old/new are the validated before/after text)
{ "action":"edit","filename":"main.py","language":"python",
  "old_string":"...","new_string":"...","replace_all":false,
  "start_line":12,"occurrences":1,"preview":"...","truncated":false }

// read_file  (content is raw text, NO "N: " prefixes)
{ "action":"read","filename":"main.py","language":"python",
  "content":"...","start_line":1,"end_line":100,"total_lines":240,"truncated":true }
```

- `language` is a Shiki/Streamdown id (you already use `@streamdown/code`);
  unknown → `"text"`.
- Long text is capped at 50 000 chars (`truncated: true`). The live `tool_delta`
  stream is **not** capped.
- `chars` is a **character** count, not bytes.
- `display` is **omitted** for non-file tools and for non-plain-text file results
  (errors, `.zip`, binary, empty) → keep your existing card for those.

### 3. Persisted display → `tools[]` in history

`GET /api/conversations/{cid}` now returns, on an assistant message that folded
tool rows:

```json
{ "role":"assistant", "content":"... ## Tool: create_file ...",
  "tools": [ { "name":"create_file", "display":{ ... } }, { "name":"read_file" } ] }
```

- **Positional contract:** `tools[k]` = the **k-th `## Tool:` section** in that
  message's `content` (same order, same count).
- An entry with only `{"name"}` had no display → keep your generic card.
- Key omitted entirely when the message folded no tool rows.

### 4. The `## Tool:` sections still exist

For backward compatibility the raw `## Tool: <name>` section is still in
`content` (and `done.reply`). When you have a `display` for a section, **render
the structured card and hide that section's text**.

## What to build

1. **`lib/sse.ts` / `lib/types.ts`:** add `tool_delta` and `tool_result` to the
   `StreamEvent` union and parser.
2. **Live card:** accumulate `tool_delta.t` per `i` for `create_file`/`edit_file`
   and stream it into the tool card (syntax-highlighted, works great with
   `Streamdown`). Keep the `tool_call` filename pill as-is.
3. **Settled card:** on `tool_result`, replace the index-`i` live card with a
   structured card:
   - `create` → code block (`language`, `content`),
   - `edit` → diff (`old_string` vs `new_string`, show `start_line`/`occurrences`),
   - `read` → code/line view (`content`, `start_line`/`end_line`, note
     `truncated` / "showing X–Y of N").
   Fall back to your existing card when no `display` arrives.
4. **History:** render `tools[]` the same way (map `tools[k]` to the k-th
   section, hide the section when a `display` is present).
5. **Reset** your live tool accumulator whenever a `status` frame arrives.

## Gotchas

- **Reset on `status`.** The index `i` restarts at 0 every round; do not append a
  new round's `tool_delta` onto the previous round's card.
- **Settled without live.** An empty-args call emits no `tool_call`/`tool_delta`
  but still yields a `tool_result` — handle a card that appears settled directly.
- **Never show the `## Tool:` prose** for a file tool when you have a `display`.
- Everything new (`tool_delta`, `tool_result`, `tools[]`) is UI-only: it is never
  in `done.reply`, never scored, never billed. Ignoring it is safe.

## Files (Ordo)

- `ordo/llm/tool_args.py` — live JSON string-value decoder.
- `ordo/tools/display.py` — display payload builders + language map.
- `ordo/llm/provider.py` — `ToolDeltaEvent`, `ToolResultEvent.display`/`.index`.
- `ordo/llm/chat_service.py`, `ordo/api/streaming.py`, `ordo/api/chat_routes.py`.
- Contract: `docs/miniapp-api.md`, `docs/miniapp-dev-guide.md`.
- Spec: `docs/superpowers/specs/2026-10-24-miniapp-tool-display-design.md`.
