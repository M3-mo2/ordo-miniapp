# Deploying the Ordo Mini App (test environment first)

Three pieces, in this order. **Do not skip step 3 before step 2 works**: the
Worker is a blind relay, so if the origin does not answer, the Worker just
forwards a 502 and nothing is debuggable.

```
Telegram  ->  Worker (<name>.workers.dev)  ->  Zerops `miniapp`  ->  Zerops `ordoapi` (private)
```

## 1. Zerops project and services

Create a project (e.g. `ordo-test`) with:

| Service | Type | Notes |
|---|---|---|
| `ordoapi` | Python 3.12 / Ubuntu | The Ordo bot+API. **No public port needed** — `miniapp` reaches it by hostname over the project's private network. |
| `miniapp` | Node.js 24 | This repo. Public port 3000. |
| `db` | PostgreSQL | Only if the test Ordo needs its own database. |

`zerops.yaml` in this repo is already written for the `miniapp` service: it builds
with `npm ci && npm run build`, copies `public/` and `.next/static` into the
standalone output, ships only `.next/standalone`, and runs
`node .next/standalone/server.js`.

Environment variables for `miniapp` (set in the Zerops UI, not in the repo):

- `ORDO_API_URL` — `http://ordoapi:8000` (private hostname, no scheme guessing)
- `ORDO_API_KEY` — the service key Ordo expects in `X-Api-Key`
- `APP_ORIGIN` — **the URL users will see**. Start with the Zerops URL, then switch
  it to the Worker URL in step 3. `/api/ready` returns 503 until this is set.
  The cross-site guard **fails closed** without it: an `Origin` is accepted only
  when `Sec-Fetch-Site` is `same-origin`/`none` *and* the origin matches the host
  Next.js resolved, so `Host`/`X-Forwarded-Host` spoofing cannot open it — and a
  tunnel deploy without the pin will refuse real same-origin POSTs. The process
  logs one warning when it first sees a mutating request without the pin.
- `NEXT_PUBLIC_BOT_URL` — `https://t.me/<test bot>`
- `TRUSTED_CLIENT_IP_HEADER` — **leave it unset (or empty) on this deployment.**
  It names the one request header the edge *overwrites* with the caller's
  address, and only a header the client cannot set is usable as an identity.
  Zerops publishes port 3000 directly (`httpSupport: true`) and its proxy does
  not emit a header this app can rely on being rewritten, so trusting
  `CF-Connecting-IP` here was wrong in both directions: every caller collapsed
  into one bucket (30 turns/min and 12 sign-ins/min for the whole app), and a
  client could set the header to mint a bucket or burn a named victim's.
  With it unset: turns and uploads are budgeted per **session token hash** (a
  caller cannot choose it), and `/api/session` — which runs before a session
  exists — is bounded by an app-wide ceiling (`ORDO_SESSION_GLOBAL_PER_MINUTE`,
  600/min), not by a header. Set it **only** when something in front really
  overwrites that header: `x-real-ip` behind an nginx that sets it, or
  `cf-connecting-ip` when Cloudflare is in front of the origin. The Worker in
  step 3 is a blind relay, so check which header actually arrives (log one
  request) rather than assuming Cloudflare's name is present at the origin. A
  value that is absent or not a single IP collapses to the anonymous bucket; it
  never opens a fresh one.

Limits and timeouts (defaults are fine; documented so an operator can see them):

| Variable | Default | Meaning |
|---|---|---|
| `ORDO_MAX_CONCURRENT_REQUESTS` | 64 | In-flight proxied requests, process-wide. |
| `ORDO_MAX_CONCURRENT_UPLOADS` | 4 | In-flight uploads, process-wide (2 per session on top). |
| `ORDO_BODY_READ_TIMEOUT_MS` | 30000 | A body that has not finished arriving by then answers `408` and releases its slots. |
| `ORDO_SESSION_GLOBAL_PER_MINUTE` | 600 | App-wide sign-ins/min. With no trusted header this is also the anonymous budget. |
| `ORDO_TURN_GLOBAL_PER_MINUTE` | 1200 | App-wide turn POSTs/min, across every session. |
| `ORDO_CSP_REPORT_GLOBAL_PER_MINUTE` | 600 | App-wide CSP reports/min (per-identity is 30 when an address is trusted). |

Turn POSTs are also budgeted per session (12 burst, 30/min sustained) and
`/api/session` per trusted address (6 burst, 12/min); both are in
`lib/request-limits.ts` next to the numbers they use.

Verify the origin before involving Cloudflare:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<zerops-url>/api/health   # 200
curl -sS https://<zerops-url>/api/ready | jq .                             # ok:true
curl -sSI https://<zerops-url>/ | grep -i content-security-policy          # both CSP headers
```

## 2. Cloudflare Worker

```bash
cd deploy/cloudflare-worker
# ORIGIN_URL = the Zerops URL from step 1
npx wrangler deploy
```

`wrangler` prints the URL, e.g. `https://ordo-miniapp.<account>.workers.dev`.
Check the relay from the Worker side:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://ordo-miniapp.<account>.workers.dev/api/health
curl -sSI https://ordo-miniapp.<account>.workers.dev/ | grep -i 'csp\|security'
```

If you get a 502, the Worker cannot reach the origin (wrong `ORIGIN_URL`, or the
service is not running). If the page loads without CSS, the static copy in
`buildCommands` did not run.

## 3. Point the app at the Worker

1. Zerops UI: set `APP_ORIGIN=https://ordo-miniapp.<account>.workers.dev` and
   restart/redeploy the service. `curl /api/ready` must stay `ok:true` — the guard
   in `lib/route-helpers.ts` compares `Origin`/`Host` against `APP_ORIGIN`, so a
   mismatch makes every proxied call `403`.
2. BotFather → `/setwebapp` → choose the test bot → set the URL to the **same**
   Worker URL, including the trailing `/`.
3. Open the Mini App from Telegram and confirm the chat shell renders.

## Why not just use the Zerops URL

Cosmetic only: the Worker hides which platform hosts the app. It adds a hop and a
second thing to deploy. If a custom domain is bought later, drop the Worker and
point the domain at Zerops through Cloudflare's proxy instead — that removes the
hop and gives rate limiting/WAF at the same layer.

## Rollback

Set `APP_ORIGIN` (and the BotFather URL) back to the Zerops hostname. Nothing in
this repo depends on the Worker existing.
