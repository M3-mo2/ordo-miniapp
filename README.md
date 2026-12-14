# Ordo Mini App

The Telegram Mini App for **Ordo** — a ChatGPT-style chat interface that runs
inside Telegram's webview and talks to the Ordo HTTP API. It is a second window
into the same product as the Telegram bot: same users, same conversations, same
wallet, same subscription gate.

- **Stack:** Next.js (App Router) + TypeScript, Tailwind CSS v4, shadcn/ui,
  Inter (`next/font`), Vitest + Testing Library (jsdom).
- **Design:** always dark — near-black background, white text, blue accent.
- **Errors:** render failures show an Arabic retry screen with a small `digest` (never `error.message`); unknown routes show a not-found page linking home.
- The browser never calls Ordo directly; Next.js route handlers call Ordo
  server-to-server with the service key.

## Local development

```bash
npm install
cp .env.example .env    # then fill in the values
npm run dev             # http://localhost:3000
```

Checks (all three must pass before a task is considered done):

```bash
npm run lint && npm run typecheck && npm run test
```

`npm run typecheck` runs `next typegen` before `tsc --noEmit` — the generated
route types (e.g. `LayoutProps<"/">`) live in gitignored `.next/`, so the
generation step is required for a fresh clone to typecheck. A bare
`tsc --noEmit` fails on a clean checkout with `TS2304: Cannot find name
'LayoutProps'`.

Build with `npm run build`, never `next build` alone: the hash-based CSP needs
npm's `postbuild` hook (`scripts/apply-csp-hashes.mjs`) to replace the
`script-src 'self'` placeholder with the hashes of the exact inline scripts the
build emitted. A bare `next build` ships a policy that blocks every boot script.

Other scripts: `npm run build`, `npm run start`.

## CI

GitHub Actions runs on every push and pull request: `npm ci && npm run lint &&
npm run typecheck && npm run test` (see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml)). It is green on `main`.

## Environment variables

| Variable | Exposed to browser | Purpose |
| --- | --- | --- |
| `ORDO_API_URL` | No | Ordo API base URL (called server-side only) |
| `ORDO_API_KEY` | No | Ordo service key, sent as `X-Api-Key` server-side |
| `APP_ORIGIN` | No | Public origin (e.g. `https://chat.example.com`) that pins the cross-site request guard. **Required in production**; `/api/ready` answers 503 without it. Locally it may be unset — dev/test fall back to the request `Host` / `X-Forwarded-Host`. |
| `NEXT_PUBLIC_BOT_URL` | Yes | Bot deep link (e.g. `https://t.me/YourBot`) for the balance wall |

Only `NEXT_PUBLIC_BOT_URL` may carry the `NEXT_PUBLIC_` prefix. Never commit a
real `.env`.

## Security headers

The app sends one **enforcing** `Content-Security-Policy` (there is no
`Content-Security-Policy-Report-Only` copy). `lib/security-headers.ts` assembles
it; `npm run build`'s `postbuild` step then replaces the placeholder
`script-src 'self'` with the SHA-256 hashes of the exact inline boot scripts Next
emitted (26 script + 1 style hash in the current build), so the page runs and no
other inline script can. The policy locks `default-src`, `script-src`,
`style-src`, `img-src`, `font-src`, `connect-src`, `media-src`, `worker-src`,
`manifest-src`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`,
`frame-src 'none'` and `frame-ancestors` (the four Telegram Web hosts in
`TELEGRAM_WEB_ORIGINS`). Violations report to `/api/csp-report`.
`X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and a short
HSTS max-age are sent alongside.

## Cache headers

Cache policy is deliberate rather than inherited from Next's render defaults,
because the app sits behind a Cloudflare Worker: `/` and every `/api/**` response
carry `Cache-Control: no-store`, so neither the HTML shell nor one user's
conversation state can be served to another from a shared cache. The SSE route
overrides that default with `no-cache, no-transform` and `X-Accel-Buffering: no`
so a turn is never buffered by an intermediary. `/_next/static/**` is left alone:
Next already serves those fingerprinted files as
`public, max-age=31536000, immutable`. The Worker forwards all of these headers
(it strips only hop-by-hop plus `content-encoding`/`content-length`).

## Deploy & rotate

The Mini App runs on **Railway** behind a **Cloudflare** CNAME. The Railway
account is rotated roughly every 30 days; the user-facing URL
(`chat.<owned-domain>`) never changes — only the record's target does. The
steps below are (a) the Railway service config, (b) the one-time domain setup,
and (c) the repeatable rotation checklist.

### (a) Railway service configuration

1. Create a Railway project and **connect the GitHub repo**
   (`M3-mo2/ordo-miniapp`) as a service; pushes to the deploy branch auto-deploy.
2. **Build:** `npm ci && npm run build`.
3. **Start:** `npm run start` (Railway injects `PORT`; Next.js reads it
   automatically — do not hard-code a port).
4. **Env vars** on the service:
   - `ORDO_API_URL` — the Ordo API base URL (server-side only).
   - `ORDO_API_KEY` — the Ordo service key (server-side only).
   - `APP_ORIGIN` — the Mini App's public origin (e.g.
     `https://chat.<owned-domain>`). **Required in production**: `/api/ready`
     refuses to report ready without it because the CSRF guard would otherwise
     trust the request `Host`.
   - `NEXT_PUBLIC_BOT_URL` — the bot deep link, e.g. `https://t.me/YourBot`.
5. **Healthcheck path:** `/api/ready` (the value in `railway.json`).
   `/api/health` is a liveness-only probe that always answers 200 and never
   calls Ordo; `/api/ready` is the readiness probe that answers 503 when a
   required variable (including `APP_ORIGIN` in production) is missing. Do not
   swap them.

### (b) Initial domain setup (once)

1. Buy a cheap domain (e.g. Porkbun/Namecheap, ~$1–10 first year).
2. Add it to **Cloudflare** (free plan) and change the nameservers at the
   registrar.
3. Deploy the Mini App to Railway and note its `*.up.railway.app` address.
4. Create a Cloudflare **CNAME** `chat` → `<miniapp>.up.railway.app`
   (**proxied**).
5. In Railway, add the custom domain `chat.<owned-domain>` to the Mini App
   service → wait for cert provisioning (~2 min).
6. Store a **scoped Cloudflare API token** (DNS edit, single zone) for the
   rotation script below.

The bot's **menu button** is set by Ordo from `MINI_APP_URL` — it points at
`chat.<owned-domain>`, which never changes. **No BotFather step is needed** at
setup or on rotation, and neither is the bot token.

### (c) Rotation checklist (every rotation)

1. Create the new Railway account/project; deploy **both** services (repo
   connections → auto-deploy, re-adding env vars). Note the two new addresses.
2. **Restore Ordo's data** (SQLite + conversation files) on the new host from
   your backup — your existing, self-managed process. *The app is empty until
   this is done.* This step is **manual**.
3. Update `ORDO_API_URL` on the Mini App service → the **new Ordo address**
   (one env-var field in Railway's dashboard).
4. **Run the rotation script** with the new Mini App host:

   ```bash
   node scripts/rotate-domain.mjs <new-miniapp-host>
   ```

   It repoints the `chat` CNAME (proxied) at the new host and prints the
   before/after values. It is idempotent and fails loudly if the target, the
   record, or a required env var is missing.

   Required env for the script (see below):
   `CF_API_TOKEN`, `CF_ZONE_ID`, `CF_RECORD_NAME` (e.g. `chat`).
5. Re-add the custom domain `chat.<owned-domain>` on the new Railway Mini App
   service → cert re-issues (~2 min).
6. Smoke test: open the Mini App in Telegram and send one message.

Users see the same `chat.<owned-domain>` throughout; the menu button and bot
token need no changes.

### Rotation script

`scripts/rotate-domain.mjs` is a plain Node (`.mjs`) script — it does **not**
import the app, Next.js, or TypeScript, and can be run from outside this repo.

```bash
node scripts/rotate-domain.mjs <new-railway-host>
```

It uses the Cloudflare API v4 (`/zones/{zone}/dns_records?type=CNAME`) with
`Authorization: Bearer $CF_API_TOKEN`: it fetches the zone's CNAMEs and matches
`$CF_RECORD_NAME` client-side (so a short label works even though Cloudflare
returns FQDNs), then PUTs its `content` to the new host with `proxied: true`,
printing before/after. It exits non-zero with an actionable message when the
host argument is missing (usage), a required env var is missing, or the record
does not exist.

| Variable | Purpose |
| --- | --- |
| `CF_API_TOKEN` | Scoped Cloudflare token (DNS edit, single zone) |
| `CF_ZONE_ID` | Cloudflare zone id |
| `CF_RECORD_NAME` | Record name to update — the short label (`chat`) or the FQDN (`chat.example.com`); both work |

Example:

```bash
CF_API_TOKEN=… CF_ZONE_ID=… CF_RECORD_NAME=chat \
  node scripts/rotate-domain.mjs new-miniapp.up.railway.app
```

## Manual verification (bot-free HTTP E2E)

The full Mini App flow was driven over real HTTP against a real Ordo API
process, with **no browser and no Telegram**. The Ordo side was started
**bot-free** — never via `main.py`, so no second Telegram long-poller touches the
production bot token, and no real LLM was called.

### How it was stood up

- **Ordo harness:** `scripts/e2e-ordo-server.py` in the Ordo repo (branch
  `feat/mini-app-api`). It builds a real `Database` +
  `ConversationStore` under a temp dir, serves `create_app(services, bot)` on a
  real uvicorn server bound to `127.0.0.1:8765`, and substitutes two doubles:
  - a **scripted chat double** that yields deterministic deltas
    (`Hello from the E2E double`) — the HTTP/SSE plumbing is exercised, the model
    is not;
  - a **FakeBot membership double** for the subscription gate (no Telegram).
  It also exposes a harness-only `POST /__e2e/control` endpoint to flip the
  membership verdict, the wallet balance, and the turn speed.

  ```bash
  # from the Ordo repo, on feat/mini-app-api
  python scripts/e2e-ordo-server.py --port 8765 \
      --data-dir /tmp/opencode/e2e/ordo-data
  # print a valid initData for the dev user id
  python scripts/e2e-ordo-server.py --print-init-data --uid 990001
  ```

- **Mini App:** production build served locally, pointed at the harness:

  ```bash
  ORDO_API_URL=http://127.0.0.1:8765 ORDO_API_KEY=e2e-api-key \
    NEXT_PUBLIC_BOT_URL=https://t.me/e2e_bot \
    npm run build && npm run start
  ```

- **Traffic:** `curl` with a cookie jar, always against the **Mini App**
  (`:3000`) so the Next.js proxy layer is in the path, not against Ordo directly.

### Observed results

All requests below went browser-style to the Mini App; the proxy then called
Ordo server-to-server.

| # | Step (through the proxy) | Observed result |
| --- | --- | --- |
| 1 | `POST /api/session` with minted `initData` | `200`; body `{"user":{…}}` with **no token**; `Set-Cookie: ordo_session=…; HttpOnly; Secure; SameSite=lax; Max-Age=604800` |
| 2 | `GET /api/me`, `GET /api/gate` | `200` `{"balance_cents":500,"balance_usd":5}` and the gate payload |
| 3 | Gate, not subscribed → `GET /api/gate` + `POST /api/gate/check` | `200` `{"subscribed":false,"channels":[{target,title,url}]}`; after flipping membership to `member`, `{"subscribed":true,"channels":[]}` |
| 4 | `POST /api/conversations` → `201`; `POST …/{cid}/messages` `{"text":"hi"}` | SSE: five `delta` frames then **exactly one** `done` `{"reply":"Hello from the E2E double"}`; `content-type: text/event-stream`, `cache-control: no-cache, no-transform` |
| 5 | Slow turn + `POST …/{cid}/stop` | `{"stopped":true}`; the stream ended `event: error` / `{"code":"stopped"}` |
| 6 | New chat + `GET /api/conversations` then touch the older one | Newest-first; after a message to the older chat its `updated_at` had risen and it moved to the top (re-verifies the OR-1 `updated_at` fix) |
| 7 | Upload small `.txt` → `{"filename":"note.txt"}`; send `{"upload":…,"text":"summarize"}`; upload PNG-magic-bytes `.txt` | send streamed `done`; image rejected `400 {"code":"unsupported_file_type"}` (sniffed by content, not extension) |
| 8 | Two message turns fired quickly | Second got `409 {"code":"busy"}` (server verdict; the client-side no-op guard also exists but the server check fires first) |
| 9 | Balance set to `0` | send → `403 {"code":"no_balance"}`; upload also `403 {"code":"no_balance"}` |

Additional error-contract checks, all through the proxy: send while not
subscribed → `403 not_subscribed` + `channels`; no cookie → `401 bad_session`
without calling Ordo; bad `initData` → `401 bad_initdata`; missing/foreign
conversation → `404 not_found`; empty text → `400 empty_text`; unknown upload
name → `400 bad_upload`; no multipart file → `400 no_file`; wrong `X-Api-Key` at
Ordo → `401 bad_api_key`.

### Limits of this verification

- **No browser rendering was checked.** No browser automation was available, so
  the React UI, layout, dark theme, Tailwind/shadcn styling, and client-side
  stream parsing were not visually inspected. Only the HTTP contract and the
  Next.js proxy layer were verified.
- **The chat double stands in for the real LLM.** Replies are scripted, so real
  model output, tool rounds, autotitling via the model, and provider error paths
  were not exercised end to end (they are covered by Ordo's own test suite).
- **No real Telegram.** Membership was a double verdict, so the live
  `get_chat_member` call and the bot's menu button were not exercised.
- The harness (server, doubles, and `curl` driving) lives in the Ordo repo /
  `/tmp`; it is a verification aid, not a production entrypoint.

## Known gaps

- **History tool-calls are ignored.** `GET /api/conversations/{cid}` can return
  `tool_calls` on stored messages, but the client reads only `role`/`content`
  (`lib/types.ts`). This is acceptable for v1 (history is text-only and live
  tool rounds already stream as text); rendering stored tool-call metadata is a
  to-do for a later UI, if the owner wants it.

## Documentation

- [`docs/miniapp-api.md`](docs/miniapp-api.md) — the Ordo HTTP API contract
  (error codes, SSE event shapes). **Build against this, never against Ordo's
  source.**
- [`docs/miniapp-dev-guide.md`](docs/miniapp-dev-guide.md) — running Ordo and
  developing against its API locally.
- [`AGENTS.md`](AGENTS.md) — commands, conventions and rules for agents working
  in this repo.

> `docs/*.md` are **copies** from the Ordo repository, which is the single
> source of truth for them. Do not edit them here; regenerate from Ordo when the
> contract changes.
