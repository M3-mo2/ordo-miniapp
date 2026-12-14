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
