# Ordo Mini App — API Reference

This document is the interface contract between the **Ordo HTTP API** (served by
the Ordo Python process) and the **Next.js Telegram Mini App**. The Mini App
lives in a separate repository and must not need to read Ordo's source code.
Everything below is traceable to the implementation in this repository.

The Ordo repo is the **source of truth**: if this document and the code ever
disagree, the code wins and this document is a bug.

---

## 1. Purpose and architecture

Ordo exposes a small in-process HTTP API so a web client (the Mini App) can be a
**second window into the same product**: same users, same conversations, same
wallet, same subscription gate. The Telegram bot is unchanged.

**The browser never calls Ordo directly.** The Next.js backend holds the
`X-Api-Key` service key and calls Ordo **server-to-server**. This is a security
requirement: the service key must never reach the browser.

```
User's phone (Telegram webview)
        │  opens Mini App; Telegram supplies initData
        ▼
chat.<owned-domain>            ← the only address users ever see
        │  Cloudflare (DNS + proxy)
        ▼
<miniapp>.up.railway.app       ← Next.js Mini App (frontend + backend routes)
        │  browser ⇄ Next.js backend
        │  Next.js backend sets an httpOnly cookie holding the Ordo session token
        ▼
Ordo HTTP API                  ← backend-only, raw Railway domain
  (same Python process
   as the bot)                    header: X-Api-Key: <MINI_APP_API_KEY>
        │                         header: Authorization: Bearer <session token>
        ▼
Ordo SQLite (users, conversations, wallet, gate config)
```

The recommended pattern is:

1. The browser calls the **Next.js backend** (same origin as the Mini App).
2. The Next.js backend calls **Ordo** with `X-Api-Key` (always) and, for
   user-scoped routes, `Authorization: Bearer <token>`.
3. After a successful `POST /api/session`, the Next.js backend stores the Ordo
   session token in an **httpOnly cookie** and never exposes it to JavaScript.

### There is no CORS

The API sets **no CORS headers** and is not intended to be called from a browser.
Do not add Ordo's URL to a browser `fetch`/`EventSource` call — it will fail and
it would leak the service key anyway. The browser talks only to the Next.js
backend; only the backend talks to Ordo. (This mirrors the design's non-goal "no
public browser login".)

---

## 2. Authentication

Two independent layers guard every request:

| Layer | Header | Who holds it | Applies to |
|---|---|---|---|
| Service key | `X-Api-Key: <MINI_APP_API_KEY>` | Next.js backend | **Every** `/api/*` request |
| Session token | `Authorization: Bearer <token>` | Next.js backend (httpOnly cookie) | Every user-scoped route |

The only route that does **not** require the bearer token is `POST /api/session`
(it is the route that mints the token). It still requires `X-Api-Key`.

### Step by step

1. **Obtain `initData` in the Telegram webview.** Telegram exposes it on
   `window.Telegram.WebApp.initData` as a URL-encoded query string. Send it to
   the **Next.js backend**, never straight to Ordo.
2. **`POST /api/session`** with body `{"initData": "<the raw string>"}` and the
   `X-Api-Key` header.
3. **Receive `{"token": "...", "user": {...}}`.** Store `token` in an httpOnly
   cookie on the Next.js side.
4. **Send `X-Api-Key` on every call** and `Authorization: Bearer <token>` on
   every user-scoped call.

### Cookie flags (the Telegram iframe)

Telegram renders the Mini App inside a **cross-site iframe**: the top-level
document is `web.telegram.org` (or the desktop/mobile client), while the Mini App
itself is served from your own origin (the Cloudflare tunnel). Browsers refuse to
store a `SameSite=Lax` / `Strict` cookie that is set from a cross-site context,
so a lax cookie is silently dropped and every follow-up call answers
`401 bad_session`. Set the session cookie with:

```
Set-Cookie: ordo_session=<token>; HttpOnly; SameSite=None; Secure; Path=/; Max-Age=604800
```

`SameSite=None` **requires** `Secure`, which in turn requires HTTPS — serve the
Mini App over HTTPS in production (the Cloudflare tunnel does this). Locally, use
an HTTPS dev server or test through the tunnel, because a `Secure` cookie is not
stored over plain `http://localhost`. Client `fetch` calls to the Mini App's own
`/api/*` should pass `credentials: "include"` so the cookie is attached
explicitly.

### Lifetimes and expiry

- **Session token TTL: 7 days** (`7 * 24 * 3600` seconds), encoded in the token
  itself. There is no server-side session store; validity is decided by the
  signature and the embedded `exp`.
- **`initData` freshness window: 24 hours** (`max_age_seconds = 86400`), with a
  **60-second** allowance for a client clock running slightly ahead. `auth_date`
  must satisfy `now - 86400 <= auth_date <= now + 60`.
- **When the session token expires** (or is missing/forged, or the user row no
  longer exists) the API returns **`401 bad_session`**. The client must
  re-exchange: re-read `initData` from the webview and call `POST /api/session`
  again, then retry.
- **The user row is re-read from the database on every request.** A ban applied
  in the bot is honored on the very next Mini App call (the same token then gets
  `403 banned`). Session tokens do not cache user state.
- **Admins are exempt from the ban** (mirroring the bot's middleware): a banned
  admin is still let through.

---

## 3. Error envelope

Every error response has the JSON shape:

```json
{ "code": "<machine-readable code>" }
```

The one exception is **`not_subscribed`**, which adds a `channels` array so the
client can render the gate screen without a second request:

```json
{
  "code": "not_subscribed",
  "channels": [
    { "target": "@news_channel", "title": "Ordo News", "url": "https://t.me/news_channel" }
  ]
}
```

`channels` appears **only** on `not_subscribed`.

| `code` | HTTP status | When it occurs | What the client should do |
|---|---|---|---|
| `bad_api_key` | 401 | `X-Api-Key` is missing or does not match the server's key. Fires before any other check. | Fix the backend config. Never surfaces to the end user. |
| `bad_request` | 400 | `POST /api/session` or `POST .../messages` body is not parseable JSON, is not an object, or `initData` is missing/empty. | Fix the request — it will not succeed unchanged. `POST /api/session` answers this **after clearing the session cookie**, so the next call needs a fresh exchange. |
| `bad_request` | 413 | The body is over the size cap: 64 KB for a JSON body, or `initData` over 8 KB. | Mini App: close it and reopen it from Telegram. `initData` is Telegram-supplied and cannot be shrunk, so re-reading it and retrying sends the same string past the same cap and fails identically. A 413 does **not** clear the session cookie. |
| `bad_initdata` | 401 | `initData` failed HMAC validation or freshness, or its `user.id` is not an integer. | Reopen the Mini App from Telegram: a fresh launch issues fresh `initData`. Re-reading it in the same webview returns the same string (the 413 row above is the same trap). If a reopen does not fix it, the backend's validation secret and this app's `initData` disagree — fix the config; do not retry in place. |
| `bad_session` | 401 | Missing/malformed/forged/expired bearer token, or the user row no longer exists. | Re-exchange via `POST /api/session`, then retry once. |
| `banned` | 403 | The user is banned (and is not an admin). Checked at session exchange and on every user-scoped request. | Show a "you are blocked" screen. Do not retry: a decision does not expire on a retry, so no screen may offer one. The Mini App renders that screen when the exchange answers `banned`, and a `banned` on a later user-scoped request — a send, an upload, the conversation list, a create, a history load, or a stop — replaces the chat shell with it (`lib/refusal.ts` `BLOCKED_COPY`). No path may answer it with a retry or with silence. |
| `not_subscribed` | 403 | The user has not joined a required channel/group. Includes `channels`. | Render the gate screen and call `POST /api/gate/check` after the user joins. |
| `no_balance` | 403 | The wallet balance is `<= 0`. | Show the balance wall; deep-link the user back to the bot to top up. |
| `busy` | 409 | The user's shared single-turn slot is already held (e.g. a turn is running in the bot, or another Mini App turn). | Tell the user a response is already in progress; retry shortly. |
| `empty_text` | 400 | `POST .../messages` had no usable text: no `upload`, and `text` missing/blank. | Require non-empty input before sending. |
| `not_found` | 404 | Unknown `/api/*` route, or a conversation the caller does not own, or an owned row whose conversation file is missing. | Switch to a valid conversation / drop the stale id. |
| `no_file` | 400 | `POST .../uploads` had no `file` part, or the file part was empty (0 bytes). | Send a multipart form with field name `file`. |
| `file_too_large` | 413 | The uploaded file exceeds the 20 MB cap. | Reject client-side and tell the user the limit. |
| `unsupported_file_type` | 400 | `POST .../uploads` received an **image** (detected by content magic bytes, not the filename). The Mini App takes documents only. | Reject images client-side before uploading and tell the user only documents are supported — do not retry the same file. |
| `bad_upload` | 400 | `POST .../messages` carried an `upload` name that is not a bare, sanitized filename present in this conversation's workspace. | Only send filenames the uploads route just returned. |
| `error` | 500 | Unexpected server failure (e.g. `POST /api/conversations` could not read back the row it just created; a non-404 error under `/api`). | Retry once; if it persists, surface a generic error. |

**Mini-App-local refusals.** Six codes come from this app's own routes, not
from Ordo, and are deliberately not rows in the table above (which mirrors
Ordo's contract): `forbidden` (403) — a mutating request the proxy could not
prove same-origin, so it never reached Ordo; do not retry the same request. The
browser sets the headers this checks, so a client that sees it is either on a
page served from another origin or talking to a misconfigured `APP_ORIGIN`
(without a pin the guard fails closed). `unsupported_media_type` (415) — a body
whose `Content-Type` was not `application/json` (or `multipart/form-data` on
`.../uploads`), refused before parsing. `switch_required` (409) —
`POST /api/session` carried a valid existing session for a different `initData`
user and no `confirmSwitch: true`; ask the user before switching, then re-post
with the flag. `invalid_session` (401) — the session cookie is present but is
not even the shape of a token (empty, junk, too long, or carrying a byte a
header cannot hold): re-exchange via `POST /api/session` exactly as for
`bad_session`; the request never reached Ordo. `too_many_uploads` (429) — this
client identity already has the maximum concurrent uploads in flight; wait for
`Retry-After` seconds and retry once. `rate_limited` (429) — the per-identity
budget for `POST /api/session` or a turn POST is empty; wait for `Retry-After`
seconds. None of them clears the session cookie: a refusal is not a logout.

The reverse holds for `POST /api/session`'s own failures: `400 bad_request`,
`401 bad_initdata`, `403 banned` and `502 error` **do** clear the session cookie
— a rejected exchange must not leave a stale token in the browser — and so does
the `401 bad_session` that a dead cookie produces. A client that sees one of
those is signed out, not looking at a hiccup: the next call has to go through a
fresh exchange. A `413 bad_request` is the exception above: the exchange never
ran, so the cookie is left alone.

`POST /api/conversations` can also return a `500 {"code": "error"}` in the
unexpected case where the newly created conversation cannot be read back.

> The streaming route's **in-stream** error codes (`busy`, `ai_unavailable`,
> `error`, `empty_reply`, `content_blocked`, `stopped`) are **not** HTTP error
> codes. They arrive inside the SSE body after a successful `200` — see §5.

---

## 4. Endpoint reference

All paths are relative to the Ordo API base URL. `{cid}` is a conversation id
(the opaque string returned by the API, not a number).

---

### `POST /api/session`

Exchange Telegram `initData` for a session token. This is the only
unauthenticated (no bearer) route, and the entry point for every flow.

- **Auth:** `X-Api-Key` only.
- **Request body:**

  ```json
  { "initData": "<url-encoded initData string from Telegram.WebApp.initData>" }
  ```

- **Success:** `200`

  ```json
  {
    "token": "<payload>.<signature>",
    "user": { "id": 1001, "first_name": "Test", "username": "tester", "language": "en" }
  }
  ```

- **Errors:** `401 bad_api_key`, `400 bad_request`, `401 bad_initdata`,
  `403 banned`, `429 rate_limited`.
- **Behavioral notes:**
  - **Per-identity budget:** 6 requests in a burst, refilling at 0.2/s
    (12/minute sustained), keyed on the client identity the edge reports (not
    on a caller-supplied `X-Forwarded-For`). Over budget is
    **`429 rate_limited`** with `Retry-After`; the request is refused before it
    takes a concurrency slot, so a flood here cannot make other routes answer
    `429 busy`. A launch is one exchange; six in a burst means a retry loop.
  - On first contact the user row is **created** exactly as the bot creates it:
    language is seeded to `"ar"` for any `ar*` Telegram `language_code`, otherwise
    to the server default (`en`); `is_admin` is set when the id is listed in
    `ADMIN_IDS`. A first-ever login also fires best-effort "user joined"
    notification and a `signup` telemetry event (both suppressed on failure).
  - On later calls the existing row is **updated** (`username`, `first_name`,
    `last_name`, `is_admin`, `last_seen`) — never duplicated.
  - A banned, non-admin user is refused **before** the token is minted.

---

### `GET /api/me`

The wallet balance for the top-bar balance pill.

- **Auth:** `X-Api-Key` + `Authorization: Bearer <token>`.
- **Success:** `200`

  ```json
  { "balance_cents": 250, "balance_usd": 2.5 }
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`.
- **Notes:** `balance_usd` is `balance_cents / 100`. When no wallet is
  configured the response is `{"balance_cents": 0, "balance_usd": 0.0}`. This
  endpoint returns **only** the balance — it does not return profile fields
  (see "Ambiguities" in the accompanying dev guide).

---

### `GET /api/gate`

Which required chats the user still has to join.

- **Auth:** `X-Api-Key` + bearer.
- **Success:** `200`

  ```json
  {
    "subscribed": false,
    "channels": [
      { "target": "-1001234567890", "title": "Ordo Group", "url": "https://t.me/c/1234567890" }
    ]
  }
  ```

  When everyone is a member:

  ```json
  { "subscribed": true, "channels": [] }
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`.
- **Notes:** The membership check is forced **live** (a leaver is gated on the
  next call). `channels` lists only **pending** targets. A misconfigured or
  unreachable target fails **open** (omitted, not gating). `url` is a public
  `https://t.me/<username>` for `@username` targets, or Telegram's internal
  `https://t.me/c/<id>` deep-link for numeric ids.

---

### `POST /api/gate/check`

Re-run the live membership check (the "I've joined — continue" button).

- **Auth:** `X-Api-Key` + bearer.
- **Request body:** none.
- **Success:** `200` — the same shape as `GET /api/gate`.
- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`.
- **Notes:** On a transition to `subscribed: true`, best-effort side effects fire
  (admin join notification + referral award). They are suppressed on failure and
  never fail this response.

---

### `GET /api/conversations`

The caller's conversations, **newest-first**. Shared with the Telegram bot.

- **Auth:** `X-Api-Key` + bearer.
- **Success:** `200`

  ```json
  [
    {
      "id": "a_new",
      "title": "New",
      "updated_at": "2026-03-01T00:00:00+00:00",
      "created_at": "2026-03-01T00:00:00+00:00",
      "message_count": 0
    }
  ]
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`.
- **Notes:** Always an array (possibly empty). Another user's conversations never
  appear. The response is **not paginated** in v1 — it is the full list.

---

### `POST /api/conversations`

Create a new conversation. Mirrors the bot's `/new`.

- **Auth:** `X-Api-Key` + bearer.
- **Request body:** none.
- **Success:** `201` — a single conversation meta object:

  ```json
  {
    "id": "c_9f2a1b",
    "title": "New chat",
    "updated_at": "2026-10-21T12:00:00+00:00",
    "created_at": "2026-10-21T12:00:00+00:00",
    "message_count": 0
  }
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`,
  `500 error` (unexpected).
- **Notes:** The endpoint intentionally goes through the bot's `new_chat` path,
  so the same notifier hook fires as in Telegram. A newly created conversation
  has the title `"New chat"` and `message_count: 0`; send a message to populate
  it.

---

### `GET /api/conversations/{cid}`

Meta plus stored message history for one conversation (for switching/rendering).

- **Auth:** `X-Api-Key` + bearer.
- **Success:** `200`

  ```json
  {
    "meta": {
      "id": "own",
      "title": "Own",
      "updated_at": "2026-01-01T00:00:00+00:00",
      "created_at": "2026-01-01T00:00:00+00:00",
      "message_count": 2
    },
    "messages": [
      { "role": "user", "content": "hi" },
      { "role": "assistant", "content": "hello" }
    ]
  }
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`, `404 not_found`.
- **Notes:** Ownership is checked first; a foreign conversation returns `404`
  (its existence is never leaked). An owned row whose conversation file is
  missing is also `404`. `messages` are returned **for presentation**: the
  stored OpenAI-style dicts are passed through a folding step that turns each
  stored `role:"tool"` row into a `## Tool: <name>` section (terminated by
  `<!-- /tool -->`) inside an assistant message's `content`, matching the LIVE
  stream (§5). A client therefore parses the *same* `## Tool:` shape whether the
  turn just streamed or a history document was reloaded, and never receives a
  raw `role:"tool"` entry. Rows that are not tools (`user`, `assistant`) are
  returned as stored (`{"role", "content"}`, plus `tool_calls` on an assistant
  row when present).
  An assistant message may also carry `attachments`, the files that message
  produced or worked on (see `GET /api/conversations/{cid}/files/{filename}`):

  ```json
  {
    "role": "assistant",
    "content": "Done — the report is attached.",
    "attachments": [{ "filename": "report.pdf" }]
  }
  ```

  Only `filename` is part of the presentation contract; any other fields in an
  attachment object are opaque metadata that the Mini App must not rely on.

  An assistant message that produced files also carries an **`attachments`**
  array — the exact payloads the live `attachment` frames carried (§5
  "Attachments"), so a reloaded thread shows the same download list:

  ```json
  { "role": "assistant", "content": "...", "attachments": [
    { "filename": "main.py", "size": 812, "zipped": false, "count": 1 }
  ] }
  ```

  The key is **omitted entirely** on messages that produced no files (never
  `[]`).

  An assistant message whose `content` folded one or more tool rows also carries
  a **`tools`** array — the structured display for each folded `## Tool:`
  section, in the same order, so a reload renders the same rich cards the live
  `tool_result` frame did (§5 "Structured tool results"):

  ```json
  { "role": "assistant", "content": "... ## Tool: create_file ...", "tools": [
    { "name": "create_file", "display": { "action": "create", "filename": "main.py", ... } },
    { "name": "read_file" }
  ] }
  ```

  - **Positional contract:** `tools[k]` corresponds to the **k-th `## Tool:`
    section** in that message's `content` (same order, same count).
  - An entry whose row had no structured display (a non-file tool, an error)
    carries `{"name": "<tool>"}` only — keep your existing card for that section.
  - The key is **omitted entirely** on messages that folded no tool rows (never
    `[]`).
  - The `## Tool:` sections remain in `content` (backward compatible); render
    the `tools[]` card and hide the section when a `display` is present.

---

### `POST /api/conversations/{cid}/messages`

Send one chat turn and consume the **SSE stream**. See §5 for the stream format.

- **Auth:** `X-Api-Key` + bearer.
- **Request body:**

  ```json
  { "text": "hello" }
  ```

  or, to reference a previously uploaded file:

  ```json
  { "upload": "notes.txt", "text": "summarize this" }
  ```

  - `text` — the request. Required unless `upload` is present.
  - `upload` — optional; the name of a file **already stored** by
    `POST .../uploads` in this conversation.

- **Success:** `200` with `Content-Type: text/event-stream` and the SSE body
  described in §5.
- **Errors (HTTP, before the stream starts):** `401 bad_api_key`,
  `401 bad_session`, `401 invalid_session`, `403 banned`, `404 not_found`,
  `403 not_subscribed` (+`channels`), `403 no_balance`, `409 busy`,
  `429 rate_limited`, `400 empty_text`, `400 bad_upload`.
- **Pre-chat check ordering (this decides which error you see first):**

  1. **Ownership** → `404 not_found`
  2. **Subscription gate** → `403 not_subscribed` (with `channels`)
  3. **Balance** → `403 no_balance`
  4. **Busy** → `409 busy`
  5. **Turn text** → `400 empty_text` / `400 bad_upload`

  ...and only then does the SSE stream begin. `require_user` (the ban check)
  runs before all of these.
- **Behavioral notes:**
  - On success the conversation becomes the user's current conversation (shared
    state with the bot).
  - With `upload` and no `text`, the server substitutes the standard
    "inspect this file and ask what is needed" instruction (see §6). With
    `upload` and `text`, the `text` is used verbatim as the request.
  - A bad `upload` name is rejected here, before the stream — no `200` is sent.
  - **Per-identity budget:** 6 turns in a burst, refilling at 0.5/s (30/minute
    sustained), for the same trusted identity as `/api/session`. Over budget is
    `429 rate_limited` with `Retry-After`, before any concurrency slot is taken.

---

### `POST /api/conversations/{cid}/uploads`

Store a document in the conversation's workspace, then reference it from the
next `messages` call. This route does **not** contact the model.

- **Auth:** `X-Api-Key` + bearer.
- **Request:** `multipart/form-data` with a single field named **`file`**.
- **Success:** `200`

  ```json
  { "filename": "notes.txt" }
  ```

  Use the returned `filename` as the `upload` value on the next `messages`
  call.
- **Errors:** `401 bad_api_key`, `401 bad_session`, `401 invalid_session`,
  `403 banned`, `404 not_found`, `403 not_subscribed` (+`channels`),
  `403 no_balance`, `429 too_many_uploads`, `413 file_too_large`, `400 no_file`,
  `400 unsupported_file_type`, `400 bad_upload`.
- **Behavioral notes:**
  - **Admission before bytes.** The session cookie is verified for shape before
    the body is read, and an upload is admitted only if this client identity has
    fewer than **2** uploads in flight (process-wide, fewer than **4**). Over
    either cap the answer is **`429 too_many_uploads`** with `Retry-After: 1`;
    the slot is released when the request finishes, fails or is refused. This
    is what stops an unauthenticated caller buying a buffered 20 MB body with a
    made-up cookie.
  - Size cap: **20 MB** (`20 * 1024 * 1024` bytes). Oversize is detected twice:
    an early `Content-Length` pre-check (before reading the body) and a bounded
    chunked read; both answer `413`.
  - **Documents only, decided by content.** After the size checks and before
    anything is written, the uploaded bytes are inspected for image magic
    numbers (PNG, JPEG, GIF, BMP, WEBP, TIFF, ICO, HEIC/AVIF). An image is
    rejected with `400 unsupported_file_type` **regardless of its filename or
    the client-declared content type** — a `.txt` full of PNG bytes is still an
    image, and plain text named `photo.png` is accepted. This is an API-boundary
    product rule: the Telegram bot still accepts images sent to it directly.
  - Check order is ownership → gate → balance → size → image content, so an
    unsubscribed or broke user always sees their `403` before a `413`/`400`, and
    an oversize or empty file is reported before the type is inspected.
  - The **busy slot is deliberately not checked** here: a file may be stored
    while a turn is in flight (the bot does the same).
  - The stored note is recorded in history with **no caption**, and the agent is
    deliberately **not** woken — the following `messages` call carries the
    request text.
  - Filename rules are in §6; the returned name may differ from the sent name
    (see "unique naming" there) — always use the returned value.

---

### `GET /api/conversations/{cid}/files/{filename}`

Download a file already stored in the conversation's workspace — either one the
user uploaded through `POST .../uploads` or one the assistant produced. The
filename is the one returned by the uploads route or carried in a stored
message's `attachments[i].filename`.

- **Auth:** `X-Api-Key` + bearer.
- **Success:** `200` with the raw file bytes.
  - `Content-Type` is `application/zip` for a bundle, otherwise a media type
    guessed from the filename.
  - `Content-Length` describes the bytes sent.
  - The Mini App BFF adds `Content-Disposition: attachment; filename="…"` and
    `Cache-Control: no-store`; the Ordo response itself is the raw file.
- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`, and — for every
  other failure — **`404 not_found`**. That includes a conversation the caller
  does not own, a filename that is not referenced by the conversation history,
  and a name that is not a bare, safe filename. The route deliberately reports
  all of them the same way so it cannot be used to probe for files or foreign
  conversations.
- **Notes:**
  - There is **no gate and no balance check**: reading back a file you already
    own works even when the wallet is empty.
  - The filename is a single path segment. The Mini App BFF rejects values
    containing `/`, `\`, `..`, a NUL, or a percent-escape that changes the name
    (with `404 not_found`) before forwarding it to Ordo.
  - The BFF streams the response body rather than buffering it, so a bundle can
    be tens of megabytes without being held in the Mini App process.
  - Telegram's native `WebApp.downloadFile` fetches the URL without cookies, so
    the BFF also accepts a short-lived signed `?t=` token minted by
    `POST .../files/{filename}/link`. The token seals `{cid, filename, session,
    exp}`; the GET compares its `cid`/`filename` to the request path, so it can
    only ever read the one file it was minted for (and an expired or garbage
    token is `401 bad_session`). The cookie path is unchanged.

---

### `POST /api/conversations/{cid}/stop`

Interrupt the in-flight turn for this user (the Stop button).

- **Auth:** `X-Api-Key` + bearer.
- **Request body:** none.
- **Success:** `200`

  ```json
  { "stopped": true }
  ```

  When nothing is streaming:

  ```json
  { "stopped": false }
  ```

- **Errors:** `401 bad_api_key`, `401 bad_session`, `403 banned`, `404 not_found`.
- **Notes:** Ownership is enforced (`404` for a foreign conversation). A stop
  does **not** require the busy slot. It sets the user's shared stop signal; the
  streaming `messages` response then ends with `error {"code": "stopped"}` (§5).
  The client reads this response body: `403 banned` ends the session — the
  partial text stays and the blocked screen replaces the shell (§3 `banned`) —
  and `401 bad_session` or `404 not_found` on the current turn go to the same
  recovery a send gets (one re-exchange; drop the stale id), instead of a local
  stop that leaves a dead shell. Those two codes are read only while the stopped
  turn is still the current one: a stop answered after the turn ended on its own
  still carries them to the recovery, but a stop answered after a **newer** turn
  started leaves that turn alone (it meets the same refusal itself). Every other
  non-2xx, `401 bad_api_key` included, is a best-effort stop: the turn ends
  locally as stopped.

---

## 5. SSE streaming

`POST /api/conversations/{cid}/messages` returns a `text/event-stream` response.
The body is a sequence of frames produced by exactly this grammar:

```
event: <event-name>\n
data: <compact JSON object>\n
\n
```

- The JSON on the `data:` line is serialized compactly (no spaces) and with
  non-ASCII characters preserved. Newlines inside a value are escaped by the
  JSON encoder, so a delta containing a literal newline can never break a frame
  boundary.
- Example literal frame: `event: delta\ndata: {"t":"Hello "}\n\n`

### Event table

| Event | Payload keys | Meaning |
|---|---|---|
| `reasoning` | `{"t": "<thinking chunk>"}` | A chunk of the model's **hidden chain-of-thought** (its "thinking"), streamed live while a reasoning-capable model works out its answer. Render it in a separate, collapsible "Thinking" area — **never** append `t` to the visible answer. Optional: reasoning-capable providers may emit zero or more `reasoning` frames, always **before** the first `delta` of that round, and a non-reasoning provider emits none. See "Reasoning / thinking" below. |
| `delta` | `{"t": "<text chunk>"}` | A chunk of the assistant reply. Append `t` to the rendered message. A `delta` may also carry a **tool section** — a `## Tool: <name>` heading at a line start (preceded by a blank line if the pre-tool prose did not end in one), terminated by `<!-- /tool -->` — emitted once per tool result right after its `status` frame (see "Tool rounds" below). A client that renders Markdown can split those sections out into tool cards. |
| `status` | `{"phase": "tools", "tools": ["<tool name>", ...]}` | The model entered a tool round; show a transient "working" indicator. `tools` lists the tool names in that round. Currently `phase` is always `"tools"`. Followed by one tool-section `delta` per executed tool. |
| `tool_call` | `{"i": <int>, "name": "<tool name>", "a": "<args fragment>"}` | A live fragment of a tool call's **streamed arguments**, emitted while they arrive and **before** the tool runs. `i` is the tool-call index within the round (stable); `name` is the accumulated function name (may be `""` on the first fragments); `a` is a raw piece of the JSON arguments string — concatenate `a` per `i` to reconstruct the arguments. **Never** part of the reply: not in `done.reply`, history, guards, or billing. See "Live tool calls" below. |
| `tool_delta` | `{"i": <int>, "name": "<tool name>", "f": "<field>", "t": "<decoded text>"}` | A **decoded** fragment of a file tool's streaming argument — the code as it is written. `f` is the field being written (`"content"` for `create_file`, `"new_string"` for `edit_file`); `t` is the already-un-escaped text. Concatenate `t` per `i` and render it live (no JSON parsing). Emitted only for `create_file`/`edit_file`. **Never** part of the reply: not in `done.reply`, history, guards, or billing. See "Live tool calls" below. |
| `tool_result` | `{"i": <int>, "name": "<tool name>", "display": { ... }}` | The **settled, structured result** of one tool, once per tool result, emitted immediately **before** that result's `## Tool:` section `delta`. `display` describes what to render (code / diff / file contents); its shape is discriminated by `display.action`. `display` is **omitted** when the tool has no rich card (a non-file tool, a tool error, a skipped call) — the client keeps its generic card. `i` is the tool-call index within the round. **Never** part of the reply: not in `done.reply`, history, guards, or billing. See "Structured tool results" below. |
| `attachment` | `{"filename": "<name>", "size": <int>, "zipped": <bool>, "count": <int>}` | A file the agent **created or modified this turn**, offered for download. Metadata only — the client fetches the bytes from `GET /api/conversations/{cid}/files/{filename}`. Emitted once (or twice) immediately **before** the terminal frame: on the clean-success (`done`) path, **and** on a user-`stopped` path when files were produced before the stop. Never emitted on an errored/blocked turn. `zipped` marks a bundle; `count` is how many agent files it represents. **Never** part of the reply: not in `done.reply`, history, guards, or billing. See "Attachments" below. |
| `notice` | `{"code": "insufficient_funds"}` | The balance was spent down to zero during this turn. Show the balance wall after the turn. (Currently the only `notice` code.) |
| `error` | `{"code": "<code>"}` | Terminal failure. `code` is one of `busy`, `ai_unavailable`, `error`, `empty_reply`, `content_blocked`, `stopped`. |
| `done` | `{"reply": "<full final reply>"}` | Terminal success. `reply` is the complete assembled assistant message, **including** any `## Tool:` sections. **Never** includes reasoning. |

### Guarantees

- A turn ends in **exactly one** terminal frame: `done` **or** `error`. Never
  both, never neither.
- A `notice` frame, when present, is emitted **before** the terminal frame.
- Zero or more `reasoning`, `delta`, and `status` frames precede the terminal
  frame. No frame follows a terminal frame.
- `reasoning` frames are **not** part of the reply: they never appear in
  `done.reply` and never appear in `GET /api/conversations/{cid}` history.
  They are a transient, live-only signal.
- `tool_delta` and `tool_result` frames are **not** part of the reply: never in
  `done.reply`, never in the assistant `content`. `tool_delta` is live-only; the
  `tool_result` **`display` payload is persisted** on the tool row and resurfaced
  as `tools[]` in history (§4), so a reload renders the same cards.
- `attachment` frames, when present, are emitted immediately **before** the
  terminal frame, and only for a turn that produced files. On the clean-success
  path they precede the terminal `done`; on a user-`stopped` turn they precede
  the terminal `error {"code": "stopped"}` (when files were produced before the
  stop). An errored/blocked turn (`error`, `content_blocked`, `ai_unavailable`,
  `empty_reply`, `busy`) emits none. They carry metadata only and are
  **never** part of the reply. The same payloads **are** persisted on the
  assistant message (as `attachments`) so history can re-render the list (§4).

### Reasoning / thinking

Reasoning-capable models (e.g. DeepSeek-style endpoints) stream their
chain-of-thought into a separate field **before** producing any visible answer.
That phase can last **many seconds** — for a hard question far longer than for a
trivial one — so without it a client shows a silent typing indicator and the
answer appears to hang before the first character.

Ordo forwards that thinking live as `reasoning` frames so the client can show a
"Thinking…" panel while the model works, then reveal the answer. The reasoning
text is a **transient UI signal only**:

- It is emitted **only before** the visible `delta` frames of the same round
  (a fresh reasoning phase can precede each round).
- It is **never** folded into `delta`/`done.reply`, and **never** stored in the
  conversation (`GET /api/conversations/{cid}` returns only the visible answer).
- It is **never** evaluated by the content guard and **never** billed as reply
  tokens.
- Recommended rendering: a collapsed/expandable "Thinking" block above the
  answer, updated as chunks arrive; keep the normal typing indicator until the
  first `delta`, then let the answer section take over. When the turn ends,
  the thinking panel may stay expandable or collapse — your choice. If the client
  ignores `reasoning` entirely, it still works: the turn is unchanged from before
  this event existed (just without a visible thinking panel).

A provider that is not reasoning-capable emits **no** `reasoning` frames, so the
client must treat them as optional.

### Tool rounds

When the model calls tools, the frames for one round arrive in order:

1. `status` — `{"phase": "tools", "tools": [...]}` (the round started).
2. for each executed tool, in call order: an optional `tool_result` frame
   (when the result has a structured `display`), then one `delta` **per tool
   result**. The `t` starts on its own line with the
   `## Tool: <name>\n\n<result text>` section and **ends with the explicit
   terminator `<!-- /tool -->`** (an HTML comment, invisible when rendered).
   When the model's pre-tool prose does not already end in a newline, the
   section is preceded by a blank line so the `## Tool:` heading is at a
   **line start**.

Because a tool result is arbitrary Markdown, the terminating marker is what
tells a client where the tool body ends and the model's following prose begins;
without it, that prose would be swallowed into the tool card. The marker appears
in the live `delta`, in `done.reply`, and in the history-folding output, so all
three agree.

The section text is **not** model prose: it is the tool's own result string, so
the same content is stored in the conversation and returned by
`GET /api/conversations/{cid}` (folded into assistant `content` in the identical
`## Tool:` shape). This makes live streaming and history reload render
identically. Tool sections are never evaluated by the system-prompt guard.

**Rendering recommendation (backward compatible).** The `## Tool:` section is
the *model-facing* summary (e.g. `Created 'main.py' (2450 characters)…`). When a
`tool_result` frame with a `display` is present for the same index, render the
structured card (below) and **hide** that section's raw text; otherwise keep
your existing tool card built from the section. A client that ignores
`tool_result` entirely still works exactly as before.

### Live tool calls

While the model writes a tool call's arguments (for `create_file`, the whole file
body) the server emits `tool_call` frames carrying each fragment as it arrives,
**before** the tool runs:

```
event: tool_call
data: {"i":0,"name":"create_file","a":"{\"filename\":\"main.py\",\"content\":\"..."}
```

- `i` is the tool-call index within the round and is stable across the frames of
  one call. `name` is the accumulated function name and may be `""` on the first
  fragments. `a` is a raw fragment of the JSON arguments string; concatenate `a`
  for a given `i` (in arrival order) to reconstruct the full arguments.
- A `tool_call` is **never** part of the reply: it is not included in
  `done.reply`, not stored in the conversation, not evaluated by the content
  guard, and never billed. A client that ignores `tool_call` is unaffected.
- Use it to render a live "creating <file>…" card as soon as the filename is
  parseable from the partial arguments, instead of waiting for the whole file.
  The existing `status` frame still arrives when the tool actually runs, followed
  by the tool-section `delta` with the result.

For `create_file` and `edit_file`, the server additionally emits `tool_delta`
frames carrying the **already-decoded** text of the code as it is written, so
the client renders the code live **without parsing partial JSON**:

```
event: tool_delta
data: {"i":0,"name":"create_file","f":"content","t":"def add(a, b):\n"}
```

- `f` is the field being written: `"content"` (`create_file`) or `"new_string"`
  (`edit_file`). `t` is a fragment of the real, un-escaped text (newlines and
  quotes already decoded); concatenate `t` per `i` (arrival order).
- Emitted only for those two tools; every other tool emits no `tool_delta`.
- `tool_delta` frames are interleaved with the `tool_call` frames of the same
  call, before that round's `status`/result frames. Like `tool_call`, they are
  **never** reply text (not in `done.reply`, history, guards, or billing).
- **Reset the live card's accumulated text on each `status` frame**: `i` restarts
  at 0 every round, so a round-2 call does not continue round 1's text.

### Structured tool results

When a file tool finishes, the server emits one `tool_result` frame just before
that result's `## Tool:` section, carrying a `display` object so the client can
show a real code / diff / read card:

```
event: tool_result
data: {"i":0,"name":"create_file","display":{"action":"create", ...}}
```

`display` is discriminated by `action` — `"create"` / `"edit"` / `"read"`.
`language` is a Shiki/Streamdown language id derived from the extension (unknown
extensions → `"text"`). Long text is capped at 50 000 characters with
`truncated: true` (the live `tool_delta` stream is not capped). `display`
documents only — the bytes are still fetched via
`GET /api/conversations/{cid}/files/{filename}` (§4).

`create_file`:
```json
{ "action": "create", "filename": "main.py", "language": "python",
  "content": "def add(a, b):\n    return a + b\n", "chars": 2450, "lines": 84,
  "truncated": false }
```
`chars` is a **character** count (not bytes).

`edit_file` (`old_string`/`new_string` are the validated before/after text):
```json
{ "action": "edit", "filename": "main.py", "language": "python",
  "old_string": "return a - b", "new_string": "return a + b", "replace_all": false,
  "start_line": 12, "occurrences": 1, "preview": "11: ...\n12: ..." }
```

`read_file` (`content` is the raw text, **without** the `N: ` line prefixes):
```json
{ "action": "read", "filename": "main.py", "language": "python",
  "content": "import os\nprint(os.getcwd())\n", "start_line": 1, "end_line": 2,
  "total_lines": 240, "truncated": true }
```

`display` is **omitted** for every other tool (web_search, grep, list_files, …)
and for a file tool whose result is not a plain-text success (a tool error, a
skipped call, a `.zip`/binary/empty `read_file`). In those cases the client keeps
its existing card from the `## Tool:` section.

`tool_result` is UI-only: `display` never appears in `done.reply`, the guards, or
billing. The same `display` **is** persisted on the tool row and returned as
`tools[]` in history (§4), so a reload renders the same card.

During silent phases — notably tool execution, where no `delta`/`tool_call`
frames are produced — the server may send SSE **comment** frames:

```
: keep-alive

```

They carry no event and are ignored by clients (a parser that splits frames on
blank lines already skips a chunk whose first line starts with `:`). They exist
only so a proxy idle timeout cannot close a silent stream. The interval is
`SSE_KEEPALIVE_SECONDS` (default 15).

The Mini App's turn watchdog is driven by these 15 s keep-alives: any frame,
including this comment, resets its silence clock, so it never ends a live
thinking turn.

### Attachments

When a turn's tools **create or modify files** (`create_file`, `edit_file`),
the turn offers them for download. The rule, by how many distinct files the
**turn** produced (newest version per filename; files from earlier turns or the
rest of the workspace never count):

| Files produced this turn | What the client receives |
|---|---|
| 0 | no `attachment` frame |
| 1 | one `attachment` frame, `zipped:false`, `count:1` |
| 2 | two `attachment` frames, each `zipped:false`, `count:1` |
| 3 or more | one `attachment` frame, `zipped:true`, `count:N`, `filename:"files-<token>.zip"` |

Each `attachment` frame is metadata only:

```
event: attachment
data: {"filename":"main.py","size":812,"zipped":false,"count":1}
```

To get the bytes, `GET /api/conversations/{cid}/files/{filename}` (§4). For a
bundle, `filename` is a uniquely-named `files-<token>.zip` that already contains
every produced file (the client downloads the one archive; it does not fetch
each file). Each bundle name is **per-turn unique**, so an older message keeps
pointing at its exact archive even after a later 3+-file turn.

- Frames are emitted once, immediately **before** the terminal frame, on a
  turn that produced files. An errored/blocked turn emits none; a stopped turn
  emits the files produced before the stop.
- `attachment` is **never** part of the reply: not in `done.reply`, not
  evaluated by the content guard, and never billed. A client that ignores it is
  unaffected.
- **Persisted.** The same payloads are stored on the assistant message this turn
  produced and returned by `GET /api/conversations/{cid}` (§4) as
  `attachments`, so the download list survives a reload, a conversation switch,
  and reopening the app days later. The live frame and the stored history are
  built from one source, so they can never diverge.
- The single-file and two-file cases reference the real filenames, which — like
  all workspace files — hold their latest version.

### Literal example stream

A normal turn that streamed two deltas and completed:

```
event: delta
data: {"t":"Hello "}

event: delta
data: {"t":"world"}

event: done
data: {"reply":"Hello world"}

```

A turn that used a tool round (one result; `status`, then the tool-section
`delta`, then the next prose round):

```
event: delta
data: {"t":"Let me check. "}

event: status
data: {"phase":"tools","tools":["web_search"]}

event: delta
data: {"t":"\n\n## Tool: web_search\n\nFound 3 results for \"ordo\".\n<!-- /tool -->\n\n"}

event: delta
data: {"t":"Here is what I found."}

event: done
data: {"reply":"Let me check. \n\n## Tool: web_search\n\nFound 3 results for \"ordo\".\n<!-- /tool -->\n\nHere is what I found."}

```

The `data:` line above is shown with a rendered `\n` only for readability — on
the wire the JSON encoder escapes it, so the frame still contains no blank line.

A turn that wrote a file: the arguments stream live (`tool_call` raw fragments +
`tool_delta` decoded code), then the round runs (`status`), then the settled
`tool_result` (with `display`) lands just before the `## Tool:` section:

```
event: tool_call
data: {"i":0,"name":"create_file","a":"{\"filename\":\"main.py\",\"content\":\"de"}

event: tool_delta
data: {"i":0,"name":"create_file","f":"content","t":"def add(a, b):\n"}

event: status
data: {"phase":"tools","tools":["create_file"]}

event: tool_result
data: {"i":0,"name":"create_file","display":{"action":"create","filename":"main.py","language":"python","content":"def add(a, b):\n    return a + b\n","chars":34,"lines":2,"truncated":false}}

event: delta
data: {"t":"\n\n## Tool: create_file\n\nCreated 'main.py' (34 characters), saved it in this conversation's workspace and delivered it to the user.\n<!-- /tool -->\n\n"}

event: done
data: {"reply":"\n\n## Tool: create_file\n\nCreated 'main.py' (34 characters), saved it in this conversation's workspace and delivered it to the user.\n<!-- /tool -->\n\n"}

```

The client hides the raw `## Tool:` prose when it has the `tool_result.display`,
and renders the code from the decoded `tool_delta` text as it arrives.

A reasoning-capable turn: the model thinks first (`reasoning` frames), then the
answer streams as `delta` frames. Note `done.reply` contains **only** the answer:

```
event: reasoning
data: {"t":"We need to find a number whose"}

event: reasoning
data: {"t":" square is two…"}

event: delta
data: {"t":"The answer is "}

event: delta
data: {"t":"√2."}

event: done
data: {"reply":"The answer is √2."}

```

A turn that ran the balance down to zero, then finished:

```
event: delta
data: {"t":"Partial answer "}

event: notice
data: {"code":"insufficient_funds"}

event: done
data: {"reply":"Partial answer "}

```

A turn the provider failed mid-stream, delivered-aware billing, then ended:

```
event: delta
data: {"t":"Partial answer "}

event: notice
data: {"code":"insufficient_funds"}

event: error
data: {"code":"error"}

```

A turn the user stopped after the agent had written a file (the `attachment`
frame appears only when files were produced before the stop):

```
event: delta
data: {"t":"d0 "}

event: delta
data: {"t":"d1 "}

event: attachment
data: {"filename":"hello.py","size":812,"zipped":false,"count":1}

event: error
data: {"code":"stopped"}

```

### Client implementation warning: `EventSource` will not work

The `EventSource` browser API can only issue a **`GET`** with no request body.
This route is a **`POST`** that requires `X-Api-Key`/`Authorization` headers and
a JSON (or, at the real endpoint boundary, multipart-referenced) body, so
`EventSource` cannot be used.

Use `fetch` with a **stream reader** on the Next.js backend (and stream to the
browser through your own response), parsing frames on blank-line boundaries:

```js
const res = await fetch(`${ORDO_API_URL}/api/conversations/${cid}/messages`, {
  method: "POST",
  headers: {
    "X-Api-Key": process.env.MINI_APP_API_KEY,
    "Authorization": `Bearer ${token}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ text }),
});
const reader = res.body.getReader();
// decode bytes, split on "\n\n", parse "event:"/"data:" lines of each frame.
```

### Content guard and stop implications

- **Content guard:** if the reply trips the server's system-prompt-leak guard,
  the offending text is **never streamed**. The turn instead ends with
  `error {"code": "content_blocked"}` and **never** emits `done`. Because the
  guard is evaluated on the accumulated buffer, **some deltas may already have
  been received** before the block; the client must discard/ignore them and show
  the error, not render the partial text as a successful reply.
- **User stop:** a `POST .../stop` makes the in-flight turn end with
  `error {"code": "stopped"}` (never `done`). The partial text already streamed
  should be shown as the stopped answer. If the agent had already produced files
  before the stop, the turn offers them for download first: the server emits the
  `attachment` frame(s) immediately before the terminal `error {"code":
  "stopped"}`, and the same payloads are persisted on the assistant message, so a
  later reload renders the same download list.
- **Provider failure:** `error {"code": "ai_unavailable"}` for transient/provider
  errors; `error {"code": "error"}` for a generic failure (including a vendor
  tool-syntax leak, which is a provider defect). `error {"code": "empty_reply"}`
  when the model produced only whitespace.
- **`error {"code": "busy"}`** can appear in-stream if the shared turn slot is
  acquired by another surface between the pre-check and the turn start — treat it
  the same as the HTTP `409 busy`.

---

## 6. Uploads

Uploads are a **two-step** flow:

1. `POST /api/conversations/{cid}/uploads` — multipart, field name `file`. The
   server stores the file and returns `{"filename": "<stored name>"}`.
2. `POST /api/conversations/{cid}/messages` with
   `{"upload": "<stored name>", "text": "<optional>"}` — the turn runs with the
   file as context.

### Size cap

**20 MB** (`20 * 1024 * 1024` bytes) per file, matching the bot's own limit.

### Documents only (no images)

The Mini App accepts **documents only**. The upload route sniffs the file's
**content** (its leading magic bytes — PNG, JPEG, GIF, BMP, WEBP, TIFF, ICO,
HEIC/AVIF) and rejects any image with **`400 unsupported_file_type`**, whatever
the filename or declared content type claims. This is an **API-boundary product
rule**: images sent to the Telegram bot directly are still accepted.

### Filename validation

- The upload route sanitizes the name: it strips any directory component, then
  rejects a name that is empty, `.`, `..`, starts with a dot, or exceeds **128**
  characters. An unusable upload name falls back to the literal name **`file`**
  (it does **not** 400 the request).
- The Mini App route refuses, with **`400 bad_upload`**, a name that is not a
  single plain segment: empty or an empty stem (`.env`), `.`, containing `..`,
  any `/` or `\`, a C0/C1 control character (NUL included), a bidi control or
  other invisible format character, a name longer than **255 bytes**, a name
  with leading/trailing whitespace, or one ending in `.` or a space. Trailing
  dots and spaces are refused because Windows/SMB and several normalisers drop
  them, so `evil.txt.` and `evil.txt ` are the same file as `evil.txt`. It
  **refuses rather than rewrites** a name that fails the rule.
- The Mini App **reads the multipart part headers itself** before forwarding
  anything. A file part must carry exactly one filename parameter; a part with
  both `filename` and `filename*`, or two `filename` parameters, is refused
  with `400 bad_upload` even when the two values agree. This closes the parser
  disagreement where Node (undici) prefers `filename*` and Python
  (`python-multipart`, Ordo's parser) ignores it:
  `filename="../../etc/passwd"; filename*=UTF-8''ok.txt` validated here as
  `ok.txt` and arrived at Ordo as `../../etc/passwd`. Every name is
  NFC-normalised before it is validated and forwarded, and the forwarded body
  is re-serialised from the verified parts — Ordo never receives the original
  bytes.
- Percent-escapes are decoded **once** for that check only: a name whose decoded
  form is a traversal or a separator (`%2e%2e%2fetc%2fpasswd`, `%2Fetc%2Fpasswd`)
  is refused, while an escape that decodes to something harmless (`%20`, the `%`
  in `50%-off.txt`) passes through untouched. This route does not URL-decode the
  name it forwards, and Ordo should not decode a stored name either.
- The stored name may be **renamed to avoid collisions**: if `notes.txt` already
  exists in the workspace, the stored name becomes `notes-1.txt`, `notes-2.txt`,
  ... Always use the `filename` the upload route returned.
- On the **messages** route, `upload` must be a **bare filename** that equals its
  own sanitized form and **really exists** in this conversation's workspace.
  Anything else — a `ValueError`, a name that sanitizes to something different
  (e.g. `../../etc/passwd`), a name containing a separator, or a missing file —
  is **`400 bad_upload`**, returned before the stream starts.

### Caption semantics

The turn text is resolved as follows (mirrors the bot's document handler):

- `upload` **with** a non-blank `text` → that `text` (stripped) **is** the
  request.
- `upload` **without** text (or blank text) → the server substitutes the standard
  instruction, equivalent to:

  > `[The user just sent the file '<filename>' without any instructions. Use the read_file tool to look at its contents, then give a short overview of what it is and ask what they would like done with it.]`

- No `upload`: `text` is required and must be non-blank, else `400 empty_text`.

---

## 7. Conversations

- Conversations are **shared with the Telegram bot** — the same database rows and
  the same on-disk files. A conversation started in the bot appears in
  `GET /api/conversations`, and a turn sent through the Mini App is in the bot's
  history.
- Fields returned everywhere a conversation meta appears:
  - `id` — opaque id; use it as `{cid}`.
  - `title` — display title (new conversations are `"New chat"`).
  - `updated_at`, `created_at` — timestamps. These are **UTC, offset-aware
    ISO-8601** (e.g. `2026-10-21T12:00:00+00:00`); parse them as UTC so relative
    times stay correct (a bare local parse would skew them).
  - `message_count` — stored message count.
- `GET /api/conversations` is **newest-first** by `updated_at`.
- Ownership: a conversation the caller does not own is reported as **`404
  not_found`** on every `{cid}` route. The API never reveals that a foreign
  conversation exists.
- Creating a conversation via the API uses the same bot code path (same notifier
  hook).

---

## 8. Client flows (in order)

### (a) First open

1. Read `initData` from the Telegram webview; `POST /api/session`; store the
   token.
2. `GET /api/gate`.
   - `subscribed: true` → show the chat UI.
   - `subscribed: false` → render the **gate screen** listing each
     `channels[i]` as a Join link (`url`, `title`).
3. After the user taps "I've joined — continue", `POST /api/gate/check`.
   - `subscribed: true` → enter the chat UI.
   - `subscribed: false` → keep the gate screen (they missed one).
4. Optionally `GET /api/me` to fill the balance pill, and
   `GET /api/conversations` to fill the sidebar.

**States the UI must handle:** gate-blocked, session-expired (re-exchange),
banned.

### (b) Send a message

1. Ensure a conversation exists (`POST /api/conversations` for "+ new", or use an
   existing `{cid}`).
2. `POST /api/conversations/{cid}/messages` with `{"text": "..."}`.
   - On HTTP `409 busy`, tell the user a response is already in progress and
     retry shortly — do not open a second stream.
   - On other pre-chat `4xx`, route to the matching screen (`no_balance` →
     balance wall, `not_subscribed` → gate screen, `not_found` → refresh the
     conversation list, `bad_session` → one re-exchange (§3), `banned` → the
     blocked screen).
3. On `200`, consume the **SSE stream** (§5): render `reasoning.t` in a
   separate "Thinking…" panel (never in the answer), append `delta.t` to the
   visible answer, show `status`, and stop on `done` (render `reply`) or `error`
   (map `code`). A `delta.t` containing a `## Tool: <name>` heading at a line
   start is a tool result (§5 "Tool rounds"): its body runs until the
   `<!-- /tool -->` terminator and may be rendered as a tool card rather than
   inline text.

### (c) Stop

While a stream is open, `POST /api/conversations/{cid}/stop`. The open stream
then ends with `error {"code": "stopped"}`. Keep the partial text visible as the
stopped answer.

### (d) Attach a file

1. `POST /api/conversations/{cid}/uploads` (multipart, field `file`); keep the
   returned `filename`.
2. `POST /api/conversations/{cid}/messages` with
   `{"upload": "<filename>", "text": "<optional>"}`; consume the SSE stream as in
   (b).

The upload route answers the same account/session refusals as every other
user-scoped route (§6). `401 bad_session` and `404 not_found` there are not a bad
file: recover (one re-exchange; drop the stale id) and say the file was not
uploaded — do not tell the user to try the same upload again against a dead
cookie. `403 banned` renders the blocked screen; `401 bad_api_key` is a server
misconfiguration and is not actionable.

### (e) Download a file the agent produced

1. While consuming the stream (§5(b)), collect every `attachment` frame: each
   has `filename`, `size`, `zipped`, and `count`.
2. Render them under the finished reply as a download list (e.g. one row per
   frame, "hello.py · 812 B", or a single "files-<token>.zip (3 files)" row when
   `zipped` is true).
3. On tap, `GET /api/conversations/{cid}/files/{filename}` (through the Next.js
   backend, as always) and save the returned bytes.
4. On reload, render the same list from each assistant message's `attachments`
   array (§4) — the persisted counterpart of the live frames — so the list
   survives switching conversations, reloads, and reopening days later. A 404
   for an entry (the file was removed) is a soft "no longer available".

---

## 9. What the client must NOT assume

These are v1 product boundaries (the design's non-goals); do not build UI for
them:

- **No model/provider picker.** Routing is admin-internal, as in the bot.
- **No trial claim.** The free-trial funnel stays in the bot.
- **No balance top-up inside the Mini App.** The Mini App only displays balance
  and blocks on zero; deep-link the user back to the bot to top up.
- **English only.** No i18n.
- **Documents only.** Images are not supported.
- **Downloads are limited to files the agent produced and uploads.** The agent
  creates/modifies files, which are offered as `attachment` frames and recorded
  in history `attachments`; the client can download those, plus its own uploads
  by name. There is no broad file browser, no directory listing, and the
  download route refuses any name the conversation does not reference (see §4).
- **No admin, Reports Agent, or Invictus surfaces.**
- **No settings panel functionality** in v1.
- **No conversation rename/delete/archive.** The sidebar is list / switch / new.
- **No browser use outside Telegram.** The app is used inside the Telegram
  webview with a valid session.

---

## 10. Smoke-test appendix

A runnable sequence per endpoint. Two prerequisites:

- A valid `initData` for a test user. You cannot harvest one without a Telegram
  client — mint one with the dev-only snippet in
  [`miniapp-dev-guide.md`](./miniapp-dev-guide.md) §3.
- `X-Api-Key` must equal the server's `MINI_APP_API_KEY`.

Set up shell variables (placeholders — substitute your real local values; never
commit them):

```bash
export BASE="http://127.0.0.1:8080"
export API_KEY="<your MINI_APP_API_KEY>"
export INIT_DATA="<the initData your dev snippet printed>"
```

**Session → token:**

```bash
TOKEN=$(curl -s -X POST "$BASE/api/session" \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d "{\"initData\": \"$INIT_DATA\"}" | python -c 'import sys,json;print(json.load(sys.stdin)["token"])')
export AUTH="Authorization: Bearer $TOKEN"
```

**Me / gate / gate check:**

```bash
curl -s "$BASE/api/me"          -H "X-Api-Key: $API_KEY" -H "$AUTH"
curl -s "$BASE/api/gate"        -H "X-Api-Key: $API_KEY" -H "$AUTH"
curl -s -X POST "$BASE/api/gate/check" -H "X-Api-Key: $API_KEY" -H "$AUTH"
```

**Conversations list / create / history:**

```bash
curl -s "$BASE/api/conversations" -H "X-Api-Key: $API_KEY" -H "$AUTH"
CID=$(curl -s -X POST "$BASE/api/conversations" \
  -H "X-Api-Key: $API_KEY" -H "$AUTH" | python -c 'import sys,json;print(json.load(sys.stdin)["id"])')
curl -s "$BASE/api/conversations/$CID" -H "X-Api-Key: $API_KEY" -H "$AUTH"
```

**Upload a file (multipart, field name `file`):**

```bash
curl -s -X POST "$BASE/api/conversations/$CID/uploads" \
  -H "X-Api-Key: $API_KEY" -H "$AUTH" \
  -F "file=@./local-notes.txt;filename=notes.txt"
```

**Send a message (SSE — `-N` disables curl buffering):**

```bash
curl -N -X POST "$BASE/api/conversations/$CID/messages" \
  -H "X-Api-Key: $API_KEY" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"text":"hello"}'
```

**Send a message referencing an uploaded file:**

```bash
curl -N -X POST "$BASE/api/conversations/$CID/messages" \
  -H "X-Api-Key: $API_KEY" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"upload":"notes.txt","text":"summarize this"}'
```

**Stop:**

```bash
curl -s -X POST "$BASE/api/conversations/$CID/stop" \
  -H "X-Api-Key: $API_KEY" -H "$AUTH"
```

---

Verified against commit `0acbb55`.
