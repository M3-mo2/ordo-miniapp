# Architecture review — Ordo Mini App

**Verdict: NEEDS WORK.** The boundary and route pipeline are sound and enforced; the
client has two real correctness defects (a stream that ends cleanly mid-turn is accepted
as a complete answer, and non-streaming upstream calls have no deadline) plus one
contract route that is never called.

## Gates actually run (this tree, this run)

```
npm run lint       → exit 0 (no output)
npm run typecheck  → next typegen ✓; tsc --noEmit, exit 0
npm run test       → 62 files / 527 tests passed (232.47s; re-run 214.20s)
npm run build      → ✓ Compiled successfully in 20.3s; 12 static pages generated
```

`next build` (Turbopack) prints routes but no per-route JS sizes, so first-load size was
computed from `.next/server/app/page_client-reference-manifest.js` (see §8).

---

## Findings by severity

### High

#### H1 — A stream that closes cleanly before a terminal frame is shown as a complete answer
`hooks/use-chat-stream.ts:304-410`

The read loop breaks on `done` **without** checking whether a terminal frame arrived:

```ts
const { done, value } = await reader.read();
if (stale()) return;
if (done) break;                       // <-- clean EOF: no done/error was seen
...
} finally {
  if (!stale() && !terminalRef.current) {
    streamingRef.current = false;
    setStreaming(false);               // spinner off, no error, partial text kept
  }
}
```

The `catch` path is correct (reader error → generic error with partial text). The clean-EOF
path is not. Probe with a hostile stub (kept under `/tmp/ordo-probes`, not committed):

```ts
global.fetch = vi.fn(async () => byteStream(
  'event: delta\ndata: {"t":"Partial answer "}\n\n', { splitEvery: 3 },
));
...
console.log("MID-TURN messages:", JSON.stringify(result.current.messages));
console.log("MID-TURN error:", result.current.error);
expect(result.current.error).toBe("error");   // fails: got undefined
```

Observed:

```
MID-TURN messages: [{"role":"user","content":"hi"},{"role":"assistant","content":"Partial answer "}]
MID-TURN error: undefined
```

That is the exact failure mode in the brief: partial text, no completion frame, and the UI
presents the truncation as a finished reply. The contract promises “exactly one terminal
frame” (`docs/miniapp-api.md:544-551`); a proxy trim, a crash after headers, or a future
server bug must not turn into a silently truncated answer.

**Smallest fix:** in the `done` branch, if `!terminalRef.current && !stale()` call
`endTurn(GENERIC_ERROR, assistant ? [...withUser, { role: "assistant", content: assistant }] : withUser)`
before breaking. Add the probe as a permanent test.

#### H2 — Non-streaming upstream calls can hang forever (no timeout)
`lib/ordo.ts:89-111` (`ordoFetch`), used by `lib/route-pipeline.ts:303-328`,
`app/api/session/route.ts:88`, `app/api/conversations/[cid]/uploads/route.ts:68`

`ordoFetch` forwards `options.init` but never supplies an `AbortSignal`; none of the call
sites pass one. The client helpers (`hooks/use-session.ts:99-127`,
`hooks/use-conversations.ts:43-70`) have no timeout either. So:

- upstream 500 → typed `500 {code:"error"}` (correct, tested in
  `app/api/__tests__/proxies.test.ts:132-140`);
- upstream connection refused → immediate `502 {code:"error"}` (correct);
- upstream accepted the socket and then stalled → the Next route awaits forever, the
  browser fetch awaits forever, and the user sits on the loading skeleton / a dead button.

The one place this was thought about is SSE (`streamGuard`, 10-minute deadline,
`lib/route-helpers.ts:497-566`), which is correct — but it does not cover session, me,
gate, conversations, history or upload.

**Smallest fix:** in `ordoFetch`, combine `init?.signal` with `AbortSignal.timeout(ms)`
(e.g. 15s for plain JSON, none for the stream path which already has `streamGuard`) and
map a timeout to a `504 {code:"error"}` at the proxy, the way the SSE route already does
for its own deadline (`app/api/conversations/[cid]/messages/route.ts:65-78`).

---

### Medium

#### M1 — `POST /api/gate/check` has no client caller; the gate screen comment is false
`app/page.tsx:415-422`, `components/gate-screen.tsx:7-12,31-36`,
`app/api/gate/check/route.ts:9`; contract `docs/miniapp-api.md:154,883`

The route exists (`proxyJson("/api/gate/check", { method: "POST" })`) and the gate screen
says its `onRecheck` is “backed by `POST /api/gate/check`”. The real handler does:

```ts
const next = await refresh();          // GET /api/me + GET /api/gate
return next.gate?.subscribed ?? false;
```

`refresh()` → `loadProfile()` only issues `GET /api/me` and `GET /api/gate`
(`hooks/use-session.ts:245-304`). `POST /api/gate/check` is therefore a route with **no
client**, and the side effects the contract attaches to a subscription transition (admin
join notification + referral award, `docs/miniapp-api.md:285-297`) never fire from the
Mini App. `GET /api/gate` is live, so the screen still flips — which is why this has gone
unnoticed.

**Smallest fix:** make `handleRecheck` POST `/api/gate/check`, use its returned
`GateState`, then keep `refresh()` only for the balance/ready re-evaluation; or move the
POST into `useBootstrap` so the screen and the contract agree.

#### M2 — A stale conversation-list load overwrites a conversation created while it was in flight
`hooks/use-conversations.ts:105-123` (`load`), `:136-148` (`create`)

`load()` has no generation guard; its `setConversations(result.data)` always wins. The page
triggers `refreshConversations()` from the `not_found` recovery (`app/page.tsx:329-335`)
while the user can immediately create a conversation (`handleSend` → `create()`). Probe
(also `/tmp/ordo-probes`):

```
created: {"id":"c_new", ...}
after create, list: [{"id":"c_new", ...}]
after stale refresh resolves, list: []          # c_new lost
```

**Smallest fix:** add a `loadGenRef`; `load()` captures `const gen = ++loadGenRef.current`
and drops its result if `gen !== loadGenRef.current`; `create()` bumps the same counter so
an older in-flight load cannot replace the newer list.

#### M3 — `APP_ORIGIN` is “optional” in the docs but mandatory for the production healthcheck
`.env.example:19-23`, `README.md:44-46,70`, `app/api/ready/route.ts:46-58`,
`railway.json` (`healthcheckPath: /api/ready`)

- `app/api/ready/route.ts` fails readiness (503) in production when `APP_ORIGIN` is unset.
- `.env.example` says `APP_ORIGIN` is “Optional”.
- `README.md` env table omits it entirely.
- `README.md:70` says the healthcheck path is `/api/health`, while `railway.json` uses
  `/api/ready`.

A deploy that follows `.env.example`/README will build, boot, and then never pass the
Railway healthcheck. This is a documentation/config defect, not an app-logic one.

**Smallest fix:** document `APP_ORIGIN` as required in production, make `README.md:70`
match `railway.json`, and add it to the README env table.

#### M4 — First load is ~1.26 MB of JS and the whole thread is in the initial route chunk
`app/page.tsx:1` (the entire shell is `"use client"`),
`components/ai-elements/message.tsx:14-15` (`streamdown`, `@streamdown/code`),
`components/chat-thread.tsx:175-237` (maps every message, no windowing)

Measured from the build manifests:

| Part | Raw size |
|---|---|
| Next root main files | 435.1 KB |
| `/` page chunks (incl. page + route UI) | 855.4 KB |
| **First-load total for `/`** | **1,290.5 KB raw** |
| self-hosted woff2 fonts | 299.3 KB |

`static/chunks/0uadeg6z9q699.js` alone is 483.5 KB and contains `streamdown` + `shiki`;
`03lxfrxu3xqo6.js` is 315.8 KB. None of that is below the fold for a brand-new user who
has not sent a message yet, and none of it is dynamically imported. On a slow 3G link in
Cairo this is the difference between the skeleton and a usable composer. Long threads add
every message to the DOM (no virtualization).

**Smallest fix:** `next/dynamic` the markdown/Shiki renderer so the empty state and
composer hydrate without it; then virtualize or window the message list
(`components/chat-thread.tsx`). The streamdown/Shiki code is already isolated in
`message.tsx`, so this is a small change.

#### M5 — The client never enforces the 20 MB upload cap; a 3G user sends 20 MB to earn a 413
`lib/upload.ts:70-90`, `components/composer.tsx:143-160`;
server cap `lib/route-helpers.ts:259` (`MAX_UPLOAD_BYTES = 20 * 1024 * 1024`)

`uploadDocument` creates the `FormData` and sends it unconditionally; `handlePick` only
disables the picker while an upload is running and never checks `file.size`. The
transport is honest (`file_too_large` → “That file is over the 20 MB limit”), but the bytes
are already spent. This is the one place the client and server limits are not the same
value in the same place.

**Smallest fix:** export the constant from a client-importable module (the current one is
server-only and lint-fenced) and reject `file.size > MAX_UPLOAD_BYTES` in `handlePick`
before `onUploadFile`, with the same copy.

---

### Low

- **L1 — malformed-cid 404 is the only pipeline answer without `no-store`.**
  `lib/route-pipeline.ts:192-196` returns `NextResponse.json({code:"not_found"},{status:404})`
  with no headers, unlike `badSession()`/`forbidden()`/`fileTooLarge()`. Add
  `headers: NO_STORE`.
- **L2 — `encodeCid` imposes a shape the contract says does not exist.**
  `lib/cid.ts:27-58` admits only `[A-Za-z0-9._~-]+`, no leading dot, no `..`, while
  `docs/miniapp-api.md:196,858` says the id is opaque (the “never promises a shape”
  phrasing is the code comment's summary). A future
  Ordo id containing `:` or starting with `-` gets a false `404`. The file documents the
  tradeoff, but it is a real doc/client drift to re-check when Ordo changes.
- **L3 — the hook does not abort a live reader on unmount.** `hooks/use-chat-stream.ts:129-134`
  only flips `mountedRef`; `cancel()`/`abortRef` is never called from the effect cleanup.
  Page teardown (webview close) aborts the fetch, so the common case is fine, but an
  in-page unmount while streaming leaves the upstream turn running until it ends.
- **L4 — no 429 mapping.** `lib/ordo.ts:70-80` maps any unknown code to `error`; an
  upstream `429` becomes `429 {code:"error"}` with no typed retry/`Retry-After` path. Not
  in the contract today, but the brief explicitly asks about 429.
- **L5 — the SSE 200 uses `no-cache, no-transform`, not `no-store`.**
  `app/api/conversations/[cid]/messages/route.ts:102-109`. Every other proxied answer is
  `no-store`; SSE bodies are per-user conversation content too. (Security-adjacent; note
  only.)
- **L6 — `reExchangedRef` is a one-shot latch for the whole mount.** `hooks/use-session.ts:216-219,259-271`.
  If the first bootstrap re-exchanges (e.g. a stale cookie from the previous launch), a
  *second* session expiry in the same mount falls through to the generic error screen
  instead of re-exchanging again. Bounded-loop safety is good; per-event recovery is not
  present.
- **L7 — upload route buffers the whole 20 MB form, then re-encodes it.**
  `lib/route-helpers.ts:453-475` parses the form from buffered bytes and
  `app/api/conversations/[cid]/uploads/route.ts:68-72` passes the `FormData` back to
  `fetch`, which serializes it again. Bounded, but the peak is roughly two copies; worth
  knowing on a 1 GiB container.

---

## Contract-drift table

There are **10** endpoint headings in `docs/miniapp-api.md` §4 (not 11). Three further
app-local routes exist (`/api/health`, `/api/ready`, `/api/csp-report`) and are not part
of the Ordo contract. All browser calls go through the BFF; there is **no** client call to
a route that does not exist.

| # | Contract route | Server route | Client call | Method / path / body | Gap |
|---|---|---|---|---|---|
| 1 | `POST /api/session` | `app/api/session/route.ts` | `hooks/use-session.ts:134-167` | `POST /api/session`, JSON `{initData}` | OK; token correctly stripped into httpOnly cookie |
| 2 | `GET /api/me` | `app/api/me/route.ts` | `hooks/use-session.ts:252` | `GET /api/me` | OK |
| 3 | `GET /api/gate` | `app/api/gate/route.ts` | `hooks/use-session.ts:253` | `GET /api/gate` | OK (live) |
| 4 | `POST /api/gate/check` | `app/api/gate/check/route.ts` | **none** | — | **Gap M1**: “I've joined” uses `GET /api/gate` via `refresh()`; side effects lost |
| 5 | `GET /api/conversations` | `app/api/conversations/route.ts:8` | `hooks/use-conversations.ts:106` | `GET /api/conversations` | OK; refresh/create race M2 |
| 6 | `POST /api/conversations` | `app/api/conversations/route.ts:10-13` | `hooks/use-conversations.ts:137` | `POST /api/conversations`, no body | OK; 201 success propagated |
| 7 | `GET /api/conversations/{cid}` | `app/api/conversations/[cid]/route.ts:17` | `app/page.tsx:177` | `GET /api/conversations/{id}` | OK; `tool_calls` on history rows is ignored (`lib/types.ts:85-88`) |
| 8 | `POST /api/conversations/{cid}/messages` | `app/api/conversations/[cid]/messages/route.ts:35` | `hooks/use-chat-stream.ts:267` | `POST .../messages`, JSON `{text,upload?}` | SSE body OK; **H1** mid-turn truncation |
| 9 | `POST /api/conversations/{cid}/uploads` | `app/api/conversations/[cid]/uploads/route.ts:28` | `lib/upload.ts:79` | `POST .../uploads`, multipart field `file` | OK; **M5** no client size cap |
| 10 | `POST /api/conversations/{cid}/stop` | `app/api/conversations/[cid]/stop/route.ts:14` | `hooks/use-chat-stream.ts:434` | `POST .../stop`, no body | OK; `banned`/`bad_session`/`not_found` mapped |

Server-side status fidelity is otherwise faithful: 401 (`bad_session`), 403
(`banned`/`not_subscribed`/`no_balance`/`forbidden`), 404 (`not_found`), 409 (`busy`),
413 (`file_too_large` / `bad_request`), 415 (`unsupported_media_type`), 500 (`error`) and
502 (non-Ordo failure) are all covered by `app/api/__tests__/proxies.test.ts`,
`error-envelope.test.ts`, `body-limits.test.ts`, `content-type.test.ts` and
`messages/__tests__/route.test.ts`.

Client-only error envelope (`lib/route-helpers.ts:732-746`) is a good allow-list: only
`{code}` plus re-validated `channels` on `not_subscribed`.

---

## Test honesty

**Totals:** 62 files, 527 tests, all passing (232.47s, re-run 214.20s). Lint and typecheck clean.

Tests that would actually fail if the feature broke (behavioural):

- `lib/__tests__/route-pipeline.test.ts` — order and 401/404/413/415;
- `lib/__tests__/route-inventory.test.ts` — a new hand-rolled route fails CI;
- `app/api/__tests__/body-limits.test.ts`, `content-type.test.ts`, `csrf*.test.ts`,
  `proxies.test.ts` — caps, media types, guard order, status passthrough;
- `hooks/__tests__/use-chat-stream.test.ts` (32 tests) — terminal-once, stop, busy,
  reasoning/tool events, cross-chunk UTF-8, stale-turn suppression;
- `app/__tests__/{select,stop,bootstrap}-recovery.test.tsx` — session/id recovery;
- `lib/__tests__/stream-guard.test.ts`, `stream-abort.test.ts` — client abort and deadline.

Tests that mostly pin constants/config rather than drive behaviour:

- `lib/__tests__/session.test.ts` (cookie name/flags), `__tests__/security-headers.test.ts`
  (header strings), `lib/__tests__/ordo.test.ts` (the 15-code list),
  parts of `lib/__tests__/cid.test.ts` and `upload-name.test.ts`,
  `lib/__tests__/body-limits.test.ts` (`MAX_*` values).
  These are useful regression pins — they would catch a silent weakening — but they do not
  exercise a user path.

**Three behaviours with no test that deserve one:**

1. **Streaming interruption.** No test closes the SSE body *without* a terminal frame.
   The probe under H1 shows the bug; the existing `hangingSseResponse().close()` helper
   always enqueues a `done` first, so it cannot catch it.
2. **Refresh/create ordering in `useConversations`.** The reproducible stale-load race in
   M2 has no test; the switch-selection race does (`app/__tests__/ready.test.tsx:219`).
3. **Cookie expiry on a live send.** Recovery is tested for bootstrap, history-select and
   stop, but not for a `messages` POST that answers `401 bad_session` and must trigger one
   re-exchange (and not for a second expiry in the same mount, L6).

Honest note on the brief's third example: **413 is already tested** at route level
(`app/api/__tests__/body-limits.test.ts:81-172`, including “does not clear the cookie”)
and at copy level (`app/__tests__/bootstrap-refusal.test.tsx:79-114`,
`components/__tests__/composer-upload.test.tsx:135`). The missing 413 test is the
*client-side pre-check* — because the feature does not exist (M5), not because it is untested.

---

## Build and runtime

- `next.config.ts`: `cacheComponents: true`, `partialPrefetching: true`, Turbopack CSS
  rule; security headers (CSP Report-Only, HSTS 300s, nosniff, referrer policy, permissions
  policy) on `/(.*)`.
- All API routes use the **Node.js** runtime (no `export const runtime`); `app/page` is
  prerendered static, every `/api/*` is dynamic except `/api/health` and `/api/ready`
  (the latter is dynamic via `await connection()`, correctly).
- Build output: `○ /`, `○ /_not-found`, `○ /api/health`, `ƒ` for the other 11 API routes.
- Fonts: `next/font/google` self-hosts Geist + IBM Plex Sans Arabic (299.3 KB woff2, 22
  files). Images: only the markdown `<img>` override; `public/*.svg` are unused starter
  icons.
- Deploy config: `railway.json` builds via NIXPACKS, starts with `npm run start`, healthcheck
  `/api/ready`, 1 replica. **Contradiction:** README says `/api/health`, and `APP_ORIGIN`
  (required by `/api/ready` in production) is documented as optional/omitted — see M3.
  CI (`.github/workflows/ci.yml`) does run `npm run build`, so the release gate is honest.
- The browser bundle proof required by the brief:

  ```
  import of lib/ordo.ts (real): app/api/conversations/[cid]/messages/route.ts:18,
    app/api/conversations/[cid]/uploads/route.ts:15, app/api/session/route.ts:19,
    lib/route-pipeline.ts:59, lib/__tests__/ordo.test.ts:3
  all other hits are comments.
  grep -rIl 'ORDO_API_KEY|ORDO_API_URL|X-Api-Key|ordoFetch|ordoStream|requireEnv' .next/static
    → no matches (same for isSafeUploadName, rejectCrossSite, readJsonCapped, SESSION_COOKIE,
      "Ordo API error")
  ```

  The service key and server modules are only in `.next/server`. That boundary holds.

---

## UX-level architecture (brief)

- **RTL/Arabic:** per-message `dir="auto"` / `detectTextDirection` and an Arabic font are
  implemented, but the document is hard-coded `lang="en"` (`app/layout.tsx:28`) and the
  contract says “English only” (`docs/miniapp-api.md:943`). The bidi work is good; the
  language/`lang` attributes are only half-done.
- **Long threads:** no virtualization; every message and its Markdown/Shiki output is in
  the DOM. Fine for short chats, linear on long ones.
- **Accessibility:** composer textarea/buttons all have `aria-label`s, the thread is
  `role="log"`, the sidebar is a labelled `role="dialog"`; the user bubble’s action row is
  hover/long-press only, which has no keyboard equivalent.
- **Slow 3G (Cairo):** ~1.26 MB raw JS + 299 KB fonts before the chat shell is
  interactive, with Streamdown/Shiki in the first-load chunk; the stream itself is
  incremental, but the initial paint is the cost. No offline/retry UI for a dropped turn;
  the user must resend.

---

## What is genuinely good (keep it)

- `lib/route-pipeline.ts` + the ESLint fences + `lib/__tests__/route-inventory.test.ts`:
  the order is enforced, not documented. This is the strongest part of the codebase.
- `errorBody()` allow-list (`lib/route-helpers.ts:690-746`): upstream bodies are not
  forwarded verbatim.
- `streamGuard` + `releaseOnClose` (`lib/route-helpers.ts:497-604`): client abort and a
  hard SSE deadline are actually forwarded upstream, and 499/504 are distinguished.
- Cookie flags (`lib/session.ts:39-78`): `SameSite=None; Secure; HttpOnly`, and delete
  mirrors set (no `Max-Age` fight).
- `no-store` on every proxied JSON answer (with the one L1 exception).

---

## Three changes I would make first

1. **Make a clean EOF a failed turn** in `hooks/use-chat-stream.ts` (H1), with the hostile
   probe promoted to a real test. Without it, a dropped stream is a silently wrong answer.
2. **Add a deadline to `ordoFetch`** and return a typed `504 {code:"error"}` (H2), so a
   stalled Ordo is a retryable error instead of an infinite spinner on every non-SSE route.
3. **Call `POST /api/gate/check` from the gate screen** (M1) and add the load-generation
   guard in `useConversations` (M2); both are small, and together they make the contract
   and the list state honest.
