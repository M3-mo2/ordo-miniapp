# Ordo Mini App

The Telegram Mini App for **Ordo** — a ChatGPT-style chat interface that runs
inside Telegram's webview and talks to the Ordo HTTP API. It is a second window
into the same product as the Telegram bot: same users, same conversations, same
wallet, same subscription gate.

- **Stack:** Next.js (App Router) + TypeScript, Tailwind CSS v4, shadcn/ui,
  Inter (`next/font`), Vitest + Testing Library (jsdom).
- **Design:** always dark — near-black background, white text, blue accent.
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
generation step is required for a fresh clone to typecheck.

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
| `NEXT_PUBLIC_BOT_URL` | Yes | Bot deep link (e.g. `https://t.me/YourBot`) for the balance wall |

Only `NEXT_PUBLIC_BOT_URL` may carry the `NEXT_PUBLIC_` prefix. Never commit a
real `.env`.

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
   - `NEXT_PUBLIC_BOT_URL` — the bot deep link, e.g. `https://t.me/YourBot`.
5. **Healthcheck path:** `/api/health`.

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
