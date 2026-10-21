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
