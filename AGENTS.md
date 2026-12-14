# AGENTS.md — Ordo Mini App

## Commands (run all three before you call any task done)

```bash
npm run lint && npm run typecheck && npm run test
```

- `npm run lint` — ESLint (`eslint`), Next.js core-web-vitals + TypeScript rules.
- `npm run typecheck` — runs `next typegen && tsc --noEmit`. The `next typegen`
  step first emits the generated route types (e.g. `LayoutProps<"/">` into
  `.next/types`); those live in gitignored `.next/`, so without it a fresh clone
  fails with `TS2304: Cannot find name 'LayoutProps'`. Keep the generation in the
  script so a clean checkout is reproducible.
- `npm run test` — `vitest run` (single pass, jsdom; tests live next to the code
  as `*.test.ts(x)`, e.g. `components/__tests__/`).

Also available: `npm run dev` (dev server, Turbopack), `npm run build`
(production build), `npm run start` (serve a built app).

**Always build with `npm run build`, never `next build` alone.** The CSP is
hash-based: `next build` writes a `script-src 'self'` placeholder, and npm's
`postbuild` lifecycle hook (`scripts/apply-csp-hashes.mjs`) then replaces it with
the SHA-256 hashes of the exact inline scripts it emitted. A bare `next build`
without that hook ships a policy that blocks every boot script (blank body, no
SDK). `instrumentation.ts` refuses to start a production server whose routes
manifest has no `script-src` hashes, so the unsafe artifact fails at start-up
rather than in the browser.

Never inflate timeouts to hide a hang — investigate the cause instead.

### Do not bump `@vitejs/plugin-react` past 5.x

`@vitejs/plugin-react` is pinned to `5.x` deliberately. `shadcn` (a devDependency,
pulled in for the `shadcn/tailwind.css` build-time CSS source) depends on
`@babel/core@7`, while `@vitejs/plugin-react@6` requires `@babel/core@^8`; npm
ERESOLVE refuses the combination. Do not bump it casually — it will break
`npm install` / `npm ci` until the shadcn Babel dependency is resolved.

## The API contract is the boundary

- Build **against `docs/miniapp-api.md`** (and `docs/miniapp-dev-guide.md`).
  Those two files are the complete contract for the Ordo HTTP API, including
  exact error codes and SSE event shapes.
- **Never read Ordo's source code** (the Python repo at `../ordo`). The Mini App
  and Ordo are separate repositories; this repo must be buildable and testable
  from the contract alone. If the contract is missing something, it is a bug in
  the contract — fix it in Ordo and re-copy `docs/`.
- `docs/miniapp-api.md` and `docs/miniapp-dev-guide.md` are **copies**; the Ordo
  repo is the source of truth. Do not edit them here — regenerate from Ordo.

## Security rules

- Server-only env vars (`ORDO_API_URL`, `ORDO_API_KEY`) must **never** be
  prefixed `NEXT_PUBLIC_`. Only `NEXT_PUBLIC_BOT_URL` may reach the browser.
- The browser never calls Ordo directly. Every call goes browser → Next.js
  route handler → Ordo, with `X-Api-Key` + the session bearer added server-side.
- Route handlers admit requests only through `withRoute` / `withPublicRoute`
  (`lib/route-pipeline.ts`) — never by calling the steps themselves. ESLint
  fails a route that imports a pipeline step directly, and
  `lib/__tests__/route-inventory.test.ts` fails one that skips the pipeline
  without a written reason in its allow-list.
- Never commit a real `.env`. Use `.env.example` as the template; `.env*` is
  gitignored.

### Client identity and the request limits

- **`TRUSTED_CLIENT_IP_HEADER` has no default, on purpose.** It names the one
  header the edge overwrites with the caller's address. Only set it when
  something in front really rewrites that header; leave it unset when the app's
  port is public (this deployment), because a header a client can set is not an
  identity. Never add a code default back to `lib/request-limits.ts`.
- With it unset, turn and upload budgets key on the **session token hash**, so
  one session cannot spend another's, and `/api/session` is bounded by the
  app-wide `ORDO_SESSION_GLOBAL_PER_MINUTE` ceiling. A spoofed
  `CF-Connecting-IP`/`X-Forwarded-For` must be inert: if a test shows it can
  create or drain a bucket, that is a bug, not an operator setting.
- Every throttle scope also has an app-wide per-minute ceiling. Keep the
  per-identity number below the app-wide one, or one caller can fill the ceiling.
- Uploads are admitted before their body is read, so the body read has a
  deadline (`ORDO_BODY_READ_TIMEOUT_MS`, 30 s). A held slot must always be
  released — a refusal, a disconnect and a deadline are all release paths.
- The session token grammar lives in `lib/session-token.ts` and is the *mint's*
  grammar (2–4 segments, token68 alphabet, optional `=`). `/api/session` runs the
  same validator before storing a token; do not add a second, tighter copy.

## Git

- **Never run `git add -A`** (or `git add .`). Stage explicit pathspecs so
  unrelated work and untracked junk can never be swept into a commit.
- Never commit `node_modules` or build output.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
