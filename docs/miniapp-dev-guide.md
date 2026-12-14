# Ordo Mini App — Developer Guide

How to run Ordo and develop against its HTTP API locally. Read this together
with [`miniapp-api.md`](./miniapp-api.md), which is the interface contract.

---

## 1. What this is, and where things live

- The Mini App is a **separate repository** from Ordo. Planned path:
  `/home/macro/Workspaces/ordo-miniapp`; planned GitHub repo `M3-mo2/ordo-miniapp`.
- These two documents (`miniapp-api.md`, `miniapp-dev-guide.md`) are copied into
  that repo's `docs/` directory. **The Ordo repo is the source of truth** — if
  the copies drift, regenerate them from Ordo.
- The Ordo API described here lives on the current branch / pull request
  (`feat/mini-app-api`) until it is merged and deployed. Until then, treat the
  API as existing only on this branch.
- The Mini App holds **no database**. All state (users, conversations, wallet,
  gate) is owned by Ordo.

---

## 2. Run Ordo locally

The API is served **in-process, on the bot's own event loop**, and is **off by
default**. It starts only when **both** of these are non-empty:

- `MINI_APP_API_KEY` — the service key the Mini App backend sends as `X-Api-Key`.
- `MINI_APP_SESSION_SECRET` — signs session tokens.

If either is empty, the API does not start and the bot behaves exactly as
before. `PORT` sets the bind port (default `8080`; Railway injects it in
production). The server binds `0.0.0.0`.

`MINI_APP_URL` is optional and only used to point the bot's menu button at the
Mini App (see §5).

Put these in the repo's `.env` (the same file `config/settings.py` loads).
Example block (placeholders — use real local values, never commit them):

```dotenv
# The API needs both of these to start.
MINI_APP_API_KEY=dev-local-api-key
MINI_APP_SESSION_SECRET=dev-local-session-secret
PORT=8080

# Required regardless: the bot process needs a valid token, and the API
# validates initData against it (it is the HMAC key). The dev snippet in §3
# must sign with this exact token.
BOT_TOKEN=<your real bot token>

# Optional: only to point the Telegram menu button at your tunnel (§5).
MINI_APP_URL=
```

Then run Ordo from the repo root:

```bash
python main.py
```

This is the entry point. It builds services, connects to SQLite, starts Telegram
long-polling, and (when the two Mini App keys are set) starts the API. Because
`main.py` also starts the real bot, you need network access and a valid
`BOT_TOKEN`.

`.env.example` and `README.md` already document these variables — this section
only adds what you need to get a local API running; do not restate them
elsewhere.

---

## 3. Getting a valid `initData` for development

**The crux.** In production, Telegram hands the browser a signed `initData`
string. In local development there is no Telegram client to harvest it from, so
you **mint one yourself** using the bot token.

### The validation algorithm the server uses

The server validates `initData` with HMAC-SHA256 (this is what
`ordo/api/auth.py` implements, and it is Telegram's documented scheme):

1. Parse the string as `key=value` pairs.
2. Build a check string by joining every pair **except `hash`**, sorted by key,
   as `key=value`, one per line (joined with `\n`).
3. Derive the secret key: `HMAC_SHA256(key=b"WebAppData", msg=bot_token)`.
4. Expected hash: `HMAC_SHA256(key=<secret key>, msg=<check string>)`,
   hex-encoded.
5. The provided `hash` must equal the expected hash.
6. `auth_date` must be within the freshness window: `now - 86400 <= auth_date <=
   now + 60`. There is **no** other freshness mechanism; the timestamp is inside
   the signed string.

### Dev-only minting snippet

Run this from the Ordo repo root. It signs a minimal `initData` with the same
algorithm and prints it. **Dev-only** — never ship this logic to a browser, and
never expose the bot token to a client.

```python
"""dev_mint_initdata.py — DEV ONLY. Mint a signed Telegram initData locally.

Run:  python dev_mint_initdata.py <telegram_user_id>
Reads BOT_TOKEN from the environment (or .env). Never ship this.
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.parse


def mint(uid: int, bot_token: str, *, first_name="Dev", username="devuser",
         language_code="en") -> str:
    user = {
        "id": uid,
        "first_name": first_name,
        "username": username,
        "language_code": language_code,
    }
    pairs = {
        "auth_date": str(int(time.time())),
        "query_id": "AAHdF6IQAAAAAN0XohDhrOrc",
        "user": json.dumps(user, separators=(",", ":")),
    }
    check_string = "\n".join(f"{k}={v}" for k, v in sorted(pairs.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    pairs["hash"] = hmac.new(
        secret_key, check_string.encode(), hashlib.sha256
    ).hexdigest()
    return urllib.parse.urlencode(pairs)


if __name__ == "__main__":
    uid = int(sys.argv[1])
    token = os.environ["BOT_TOKEN"]
    print(mint(uid, token))
```

Notes:

- The `BOT_TOKEN` you sign with **must** be the same token the running Ordo
  process uses (`settings.BOT_TOKEN`), or the hash check fails with
  `401 bad_initdata`.
- To mint an **admin** user, use an id listed in `ADMIN_IDS` in your `.env`.
- `POST /api/session` **creates the user row on first use** — you do not need to
  seed anything. The user is created with the exact same logic as the bot
  (language seeding included).

---

## 4. Verify the API before touching any UI

Do this first — it proves your keys, token, and minted `initData` all line up:

```bash
export BASE="http://127.0.0.1:8080"
export API_KEY="dev-local-api-key"           # must equal MINI_APP_API_KEY
export INIT_DATA="$(python dev_mint_initdata.py 123456)"

TOKEN=$(curl -s -X POST "$BASE/api/session" \
  -H "X-Api-Key: $API_KEY" -H "Content-Type: application/json" \
  -d "{\"initData\": \"$INIT_DATA\"}" | python -c 'import sys,json;print(json.load(sys.stdin)["token"])')

curl -s "$BASE/api/me" -H "X-Api-Key: $API_KEY" -H "Authorization: Bearer $TOKEN"
```

A `{"balance_cents": ..., "balance_usd": ...}` response means you are wired up.
The full per-endpoint `curl` sequence is in `miniapp-api.md` §10.

---

## 5. Testing inside the real Telegram client

To open the Mini App from Telegram you need:

1. **HTTPS.** Telegram will not open a plain-HTTP Mini App. Expose your local
   server through an HTTPS tunnel (e.g. a Cloudflare Tunnel, ngrok, or similar)
   and point `MINI_APP_URL` at the tunnel's `https://...` URL.
2. **The menu button.** At Ordo startup, when `MINI_APP_URL` is set, the bot's
   chat menu button is pointed at it (an "Open" web-app button). Pointing
   `MINI_APP_URL` at your tunnel URL **is the switch** — restart Ordo after
   changing it. If `MINI_APP_URL` is empty, no menu button is set.
3. The tunnel must be reachable from the Telegram client's network, and the
   Next.js Mini App (a separate service) must itself be reachable and configured
   with `ORDO_API_URL` pointing at your tunneled Ordo.

Remember the browser still never calls Ordo directly: the **Next.js backend**
calls Ordo. In the webview test, your Mini App's backend needs the Ordo API URL
and the service key.

---

## 6. Common pitfalls

- **`401 bad_api_key`** — the `X-Api-Key` header is missing or does not match the
  server's `MINI_APP_API_KEY`. This also fires if you accidentally call Ordo
  **from the browser** instead of from the Next.js backend. The key belongs on
  the backend only.
- **No CORS, by design.** Do not `fetch` Ordo from the browser; there are no CORS
  headers and the service key would leak. The browser talks to the Next.js
  backend; the backend talks to Ordo.
- **`EventSource` won't work for streaming.** The messages route is a `POST`
  with headers and a body, so the `EventSource` API cannot be used. Use `fetch`
  with a stream reader (see `miniapp-api.md` §5).
- **Uploads must be multipart.** `POST .../uploads` expects
  `multipart/form-data` with a single field named **`file`**. A JSON body yields
  `400 no_file`. Use the `filename` the route returns as the `upload` value on
  the next `messages` call.
- **`403 banned`** — the user is banned in Ordo. Surface a blocked screen and do
  not retry. (Admins are exempt.)
- **`409 busy`** — a turn is already running for this user (in the bot or the
  Mini App; the slot is shared). Wait and retry; don't open a second stream.
- **Session expiry** — after 7 days (or if the user row disappears) calls return
  `401 bad_session`. Re-read `initData` and re-exchange via `POST /api/session`,
  then retry once.
- **`403 no_balance`** — the wallet is empty. This is **not** an error to retry:
  show the balance wall and **send the user back to the bot** to top up. There is
  no top-up flow in the Mini App.
- **Downloads need the Next.js backend too.** When the agent produces files, the
  turn's stream ends with `attachment` frames carrying metadata only (never
  bytes). Fetch each file from `GET /api/conversations/{cid}/files/{filename}`
  through your Next.js route handler — the browser still never calls Ordo
  directly, and the download URL is meaningless without `X-Api-Key` + the
  session bearer. The same payloads are persisted on the assistant message as
  `attachments` and returned by `GET /api/conversations/{cid}`, so render the
  download list from history after a reload too (live frames and history agree).
  This holds for a turn the **user stopped** as well: the `attachment` frames
  arrive live just before the terminal `error {"code":"stopped"}` (only when
  files were produced before the stop), and the same payloads are persisted, so
  a reload shows them too. An errored/blocked turn emits none.
- **The download route is allow-listed.** `GET .../files/{filename}` only serves
  a name the conversation actually references (an `attachments` entry or a
  received upload). A file that exists in the workspace but was never offered is
  `404` — do not build UI that lets users type arbitrary filenames; only render
  buttons for the `attachments` the server gave you.
- **Tool cards: the `## Tool:` section is the model's summary, not the user's.**
  Do not show the raw `## Tool: <name>` section text to the user — for file tools
  it is boilerplate ("Created 'main.py' (2450 characters)…"). When a `tool_result`
  frame carries a `display`, render that structured card instead and hide the
  section. The same `display` is persisted and returned as `tools[]` on the
  assistant message (`GET /api/conversations/{cid}` §4), so a reload shows the
  same card. `tools[k]` maps to the k-th `## Tool:` section in `content`.
- **Live code arrives decoded — don't parse JSON.** For `create_file`/`edit_file`
  the server emits `tool_delta` frames whose `t` is already the real (un-escaped)
  text; concatenate `t` per `i` and render. You never need to decode the partial
  JSON in `tool_call.a`.
- **Reset live tool state on every `status` frame.** The tool-call index `i`
  restarts at 0 each tool round, so `tool_delta`/`tool_call`/`tool_result` for a
  new round must not be appended to the previous round's card. Clear your live
  accumulator when `status` arrives.
- **A settled `tool_result` may have no preceding live card.** An empty-arguments
  call emits no `tool_call`/`tool_delta`, so handle a card that appears settled
  without a live phase.

## 7. Watching Content-Security-Policy violations

The policy ships **enforcing** (there is no `Content-Security-Policy-Report-Only`
copy). `lib/security-headers.ts` assembles it, and `npm run build`'s `postbuild`
step (`scripts/apply-csp-hashes.mjs`) replaces its placeholder `script-src
'self'` with the SHA-256 hashes of the exact inline boot scripts the build
emitted (26 script + 1 style hash today). That is why the build command is
mandatory: a bare `next build` leaves the placeholder and every boot script is
blocked. The policy is strict enough to be worth watching — `default-src`,
`script-src`, `style-src`, `img-src`, `font-src`, `connect-src` are all `'self'`,
`frame-src`/`object-src` are `'none'`, and `frame-ancestors` names only the four
Telegram Web hosts (`web`, `webk`, `weba`, `webz`).

Reports land at `POST /api/csp-report` (`app/api/csp-report/route.ts`). To watch
them, read the deploy log and grep the prefix:

```bash
railway logs | grep '\[csp\]'
# [csp] report img-src blocked https://cdn.example.net/a.png on https://chat.example.com/c/12 app.js:4
```

Three things about that line:

- **It is already redacted.** Every URL is reduced to origin + path before it is
  logged (query and fragment dropped — a document URL can carry a token there),
  and every field is length-bounded. `lib/csp.ts` holds the rules.
- **Every line is `enforce`.** The policy is not report-only: a violation is a
  request a real client tried and the browser refused.
- **Nothing here is authenticated.** The route never reads the session cookie:
  a boot failure is exactly when a violation is most interesting. It refuses
  bodies over 16 KB measured in bytes, and the body is read through a bounded
  reader that stops at that byte whether or not the request declared a length
  (a chunked body declares none, and buffering it first is how one
  unauthenticated request became an OOM). It also refuses more than 20 lines or
  more than 2 KB of log output per request, and any `Sec-Fetch-Site` other than
  same-origin. When the output budget cuts a batch short, the last line says
  `[csp] truncated N of M`, so the log is not mistaken for a complete sample.
  Every field is stripped of control characters *and* the Unicode line/paragraph
  separators (U+0085, U+2028, U+2029, U+FEFF) — readers like Python's
  `splitlines()` break on those, so stripping only C0 let a report forge a
  canonical violation line. The output has to be readable as evidence or the
  sink is worthless. The residual risk is bounded log spam from a script that
  omits that header (~2 KB per request, ~17 MB/day at 10 req/s, no per-client
  limiter in this deployment) — acceptable for a log line, which is why this
  endpoint must never be given state to change.

**Changing the policy** needs evidence first: a real Telegram session — web,
iOS, Android, desktop — with no `[csp]` lines, in particular no `img-src`
violations. If `img-src` violations appear for third-party image hosts, the
decision is whether those images are worth opening `img-src`; the log is what
turns that from a guess into a measurement.

---

Verified against commit `0acbb55`.
