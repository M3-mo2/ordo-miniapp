# Thinking / reasoning panel — handoff

> **Status:** Ordo backend implemented; a reference Mini App implementation is
> included. This document is written from the **Ordo** side and is the handoff for
> the Mini App engineers: extend or restyle the thinking UI as you see fit — the
> contract below is fixed, the presentation is not.
>
> Source of the contract: `docs/miniapp-api.md` §5 "Reasoning / thinking" (a copy
> from the Ordo repo — regenerate it there, never edit it here).

## Why this exists

Reasoning-capable models (the DeepSeek-style endpoints Ordo can route to) stream
their hidden chain-of-thought **before** any visible answer. That thinking phase
can last many seconds — far longer for a hard question than a trivial one. Before
this change, Ordo dropped those chunks, so the Mini App showed a bare typing
indicator and the answer appeared to **hang before the first character**.

Ordo now forwards the model's thinking live as `reasoning` SSE frames so the
client can show a "Thinking…" panel while the model works. This is the fix for
the "first letter takes forever on complex questions" report — it is a **perceived
latency** fix: the answer is not faster, but the wait is no longer silent.

## The contract (what the server sends)

The stream for `POST /api/conversations/{cid}/messages` gains **one** new event,
emitted **before** the first `delta` of a round:

```
event: reasoning
data: {"t":"<thinking chunk>"}
```

Rules (see `docs/miniapp-api.md` §5 for the authoritative text):

- `reasoning` frames may be **zero or more**; a non-reasoning provider emits
  none — treat them as optional.
- They arrive **only before** the visible `delta` frames (a fresh thinking phase
  can precede each round).
- The reasoning text is **never** in `delta`/`done.reply` and **never** in
  `GET /api/conversations/{cid}` history. It is a transient, live-only signal.
- A turn still ends in **exactly one** terminal frame (`done` xor `error`);
  `reasoning` changes none of the other guarantees.
- If a client ignores `reasoning` entirely, everything still works — the turn is
  exactly as before, just without a visible thinking panel.

## Reference implementation (already in this repo)

The following files implement the panel. Restyle freely; keep the behaviour.

- **`lib/types.ts`** — `StreamEvent` gained
  `| { type: "reasoning"; t: string }`.
- **`lib/sse.ts`** — the frame parser maps `reasoning` → `{ type: "reasoning", t }`
  (unknown events still yield `null`).
- **`hooks/use-chat-stream.ts`** — accumulates `reasoning.t` into a new
  `thinking` field on the hook result, via a synchronous mirror
  (`thinkingRef`) so the stream callback reads the live value. It is **never**
  appended to the `assistant` string, and it is **cleared** in `endTurn`,
  `abandonTurn` (cancel), `stop`, and `setMessages` (history load) — so it can
  never leak into the answer or a reloaded thread.
- **`components/thinking-panel.tsx`** — a collapsible panel
  (`Collapsible` from `components/ui/collapsible`). Renders `null` when
  `text === ""`. Shows "Thinking…" (pulsing) while `streaming`, "Thinking"
  otherwise.
- **`components/chat-thread.tsx`** — accepts an optional `thinking?: string`
  prop and renders `<ThinkingPanel>` above the answer of the **last** assistant
  bubble only (`isLast && thinking`).
- **`app/page.tsx`** — passes `thinking={chat.thinking}` to `<ChatThread>`.

### Tests already covering it

- `lib/__tests__/sse.test.ts` — maps the `reasoning` event.
- `hooks/__tests__/use-chat-stream.test.ts` — accumulates reasoning while
  streaming, and confirms it never enters the answer / is cleared on `done`.
- `components/__tests__/thinking-panel.test.tsx` — empty → no panel; text +
  labels; collapse/expand.
- `components/__tests__/chat-thread.test.tsx` — panel renders above the live
  answer; absent when there is no reasoning.

Run the full gate before considering any change done:

```bash
npm run lint && npm run typecheck && npm run test
```

## Where to take it further (your call)

The current panel is deliberately plain. Ideas that would improve it:

- **Streaming feel:** animate the reveal (fade/slide) as chunks arrive; keep the
  panel scrolled to the bottom while streaming.
- **Auto-collapse:** collapse when the first `delta` arrives (the answer is the
  star), leaving a tappable "Thought for 12s" summary — a common pattern. The
  hook already tells you the boundary via `streaming` (the answer starts when the
  first `delta` lands, which you can detect by tracking whether `messages` content
  became non-empty).
- **Tokens/summary:** the panel currently shows raw reasoning text. If you prefer
  a one-line "Thinking…" chip instead of the full text, that is a valid design —
  just render the trigger and hide the content by default.
- **i18n:** the labels "Thinking…"/"Thinking" are English-only right now; route
  them through the app's i18n (the rest of the UI is bilingual AR/EN).

## Note: reasoning can be disabled per-model on the server

Ordo can turn a model's reasoning phase **off entirely** via
`LLM_DISABLE_REASONING_MODELS` (a comma-separated list of exact model names) —
it forwards `reasoning_effort=<LLM_REASONING_EFFORT>` (default `none`) only for
those models. When the active model is in that list, the server emits **no
`reasoning` frames at all** and the answer starts immediately; the UI must
already handle that (it does: `reasoning` is optional and `thinking` stays
`""`). This is why the panel may never appear for some deployments — that is
expected, not a bug.

## Non-goals / do not do

- Do **not** append reasoning into the persisted message or show it in history —
  the server never sends it there, and reimplementing it client-side would make
  live and reloaded views diverge.
- Do **not** block the answer on the panel; the visible `delta` stream must render
  exactly as before.
- Do **not** edit `docs/miniapp-api.md` in this repo — fix the contract in Ordo and
  re-copy it.
