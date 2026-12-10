# Security review — Ordo Mini App (Next.js)

**Verdict: SHIP WITH FIXES.**

The app is unusually well hardened for a public BFF. I could not get the service
key into the browser, could not execute script through model/user Markdown, and
could not make a cross-site POST reach a state-changing route. What remains is a
missing browser control (clickjacking), the absence of any rate/concurrency
limit in front of key-holding proxies, and one unbounded upstream wait. Those are
real, demonstrable, and fixable without re-architecting anything.

Reviewed at `main` / `6042244`. No production Ordo host or real bot token was
used; all behavioural probes ran against `127.0.0.1` with a stub Ordo that
recorded requests.

Baseline checks (run after removing the throwaway probe test; tree left clean):

```
$ npm run lint && npm run typecheck && npm run test
...
 Test Files  62 passed (62)
      Tests  527 passed (527)
   Duration  201.21s
```

---

## Findings, by severity

### 1. [Medium] `frame-ancestors` is report-only, so the app has no clickjacking protection

**Where:** `next.config.ts:10-11` (the intended policy), `next.config.ts:100`
(the header it is actually sent under), `__tests__/security-headers.test.ts:38-52`
(test pins "no X-Frame-Options" and "CSP stays Report-Only"), and the absence of
any enforcing `Content-Security-Policy` / `X-Frame-Options` header.

**What the attacker gains:** any origin can embed the app in an iframe. The app
deliberately cannot use `X-Frame-Options` (Telegram itself frames it), so
`frame-ancestors` is the intended alternative — but a
`Content-Security-Policy-Report-Only` header never blocks anything, `frame-ancestors`
included. The test suite currently locks this in: it asserts that no
`X-Frame-Options` is sent and that CSP is report-only, while only checking that
the string `frame-ancestors` exists inside the report-only policy.

This matters because the app trusts `window.Telegram.WebApp.initData` (the only
input that turns the framed document into a logged-in chat). If an attacker
frames the app with their own valid `#tgWebAppData=…` hash (see finding 5), the
victim's browser is given the attacker's account and the attacker can overlay a
decoy page to harvest what the victim types/uploads. Even without that chain, a
report-only `frame-ancestors` is a control that is present in code and absent in
the browser.

**Probe** — built app served locally and headers read from the real response:

```
$ curl -sS -D - -o /dev/null http://127.0.0.1:3100/
HTTP/1.1 200 OK
Content-Security-Policy-Report-Only: default-src 'self'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org; ...; report-uri /api/csp-report; ...
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), usb=()
Strict-Transport-Security: max-age=300
```

There is no `Content-Security-Policy:` line and no `X-Frame-Options:` line.

**Smallest correct fix:** send an enforcing header for just this directive while
the full policy stays report-only, e.g.

```ts
{ key: "Content-Security-Policy",
  value: "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org" }
```

and change the security-headers test to assert that header exists and contains
Telegram. (Promoting the whole policy later, once QA has report data, is the
larger version of the same fix.)

---

### 2. [Medium] No rate limiting or app-side concurrency cap; uploads buffer twice

**Where:** every `/api/*` proxy — `lib/route-pipeline.ts:303-353` (`forwardJson`
/ `proxyJson`), `app/api/conversations/[cid]/messages/route.ts:56-105` (SSE),
`app/api/conversations/[cid]/uploads/route.ts:28-76`,
`lib/route-helpers.ts:350-394` (`readBodyCapped`) and `:408-475` (readers),
`app/api/csp-report/route.ts:119-172`. Per-request caps exist
(`MAX_JSON_BYTES` 64 KB, `MAX_UPLOAD_BYTES` 20 MB, SSE deadline 10 min) but
nothing bounds *how many* run at once, per client or globally. There is no
`middleware.ts` and no limiter store.

**What the attacker gains:** a single authenticated client can make the process
hold unbounded upstream work. Two concrete amplifiers:

- **Uploads:** each request is read into a `Uint8Array` (up to 20 MB), then
  `new Response(bytes).formData()` parses it (another copy) before forwarding.
  ~40 MB per concurrent upload; roughly 25 concurrent uploads can exhaust a
  1 GiB container before Ordo ever answers. The 20 MB cap bounds one request, not
  the process.
- **SSE:** every accepted turn opens an upstream `fetch` and holds it until the
  client leaves or the 10-minute deadline fires. The client-side hook prevents a
  second stream, but the server has no such rule; any script with a cookie can
  open many. (Real Ordo's per-user single-turn slot may turn some into `busy`,
  which is why this is Medium rather than High, but the app itself imposes no cap
  and the upload path has no equivalent limit.)
- Public `/api/session` and `/api/csp-report` are additionally unauthenticated,
  so they can be used to generate upstream calls/log writes at whatever rate the
  attacker can send.

**Probe** — stub Ordo; 40 concurrent SSE requests with one cookie and one
hanging JSON call:

```
$ node /tmp/probe.mjs
SSE statuses: [ 200 ] opened: 40
/api/me with hanging upstream: still-pending-after-5018ms (TimeoutError)
keeping 40 SSE streams open; closing them now

$ grep ... /tmp/stub.log
STREAM messages id=40 active=40
HANG /api/me id=41 active=41
```

**Smallest correct fix:** put a limiter in front of `/api/*` at the edge (or a
small in-process semaphore): for example 1 in-flight turn and 1 upload per
session, plus a global cap. At minimum reject a second turn per session at this
layer and bound concurrent multipart reads. Do not rely on Ordo's `busy` for
availability.

---

### 3. [Low] JSON proxy calls to Ordo have no upstream timeout

**Where:** `lib/ordo.ts:89-111` — `ordoFetch` calls `fetch()` with `...init` but
never supplies an `AbortSignal`/deadline. `ordoStream` (`lib/ordo.ts:121-144`)
does accept one, and the messages route passes the 10-minute
`streamGuard` (`lib/route-helpers.ts:497-566`), but every non-streaming proxy
(`/api/me`, `/api/gate`, conversations, upload, session) can wait indefinitely if
Ordo stalls.

**What the attacker gains:** not directly triggerable by the attacker (Ordo is
trusted), but any upstream slowdown turns into unbounded held sockets and
requests on this process, amplifying finding 2. A reverse proxy timeout would
mitigate the edge, but the app should not depend on it.

**Probe** — `/api/me` against a stub that never answers:

```
/api/me with hanging upstream: still-pending-after-5018ms (TimeoutError)
```

The request was still pending when the probe's own 5 s timeout fired; there is no
app-side timeout to observe.

**Smallest correct fix:** give `ordoFetch` a bounded `AbortSignal` (e.g. an
`ORDO_JSON_TIMEOUT_MS`, default a few seconds) and map its abort to
`504 { code: "error" }` without leaking internals.

---

### 4. [Low] Public CSP report sink is unauthenticated and unbounded per client

**Where:** `app/api/csp-report/route.ts:119-172`, caps in `lib/csp.ts:48-63`.

This one is mostly done right and I am *not* calling it a bug: the route checks
`Sec-Fetch-Site`, restricts media type, refuses declared bodies over 16 KB, reads
through a 16 KB cap even when chunked, caps output at 2 KB and 20 lines per
request, and strips control/line separators before logging
(`lib/csp.ts:81-95`, `:208-220`). I could not forge a second log line or make it
buffer an unbounded body.

The residual is availability: it is public, writes to the log, and has no
per-client limit. At a high request rate a script can still fill disk and burn
CPU proportionally (2 KB/request is a cap, not a rate). A browser on another
origin is refused by `Sec-Fetch-Site`, but a plain HTTP client is not.

**Smallest correct fix:** rate limit this path at the edge (it is a reporting
endpoint, so a small per-IP budget is enough), or add a time-windowed global log
budget.

---

### 5. [Low / not fully proven] Login CSRF via attacker-supplied `initData` hash

**Where:** `hooks/use-session.ts:196-211` reads `window.Telegram.WebApp.initData`;
`hooks/use-session.ts:134-167` posts it to `/api/session`;
`app/api/session/route.ts:90-124` forwards it; `lib/route-helpers.ts:180-195`
guards the POST only against *cross-site transport*.

`initDataUnsafe` is not trusted or used — good. The app does not itself verify
the Telegram HMAC or `auth_date`; it forwards to Ordo, and the contract says Ordo
validates HMAC + the 24 h freshness window (`docs/miniapp-api.md` §2), so
replay/expiry is not a Mini-App bug. But the exchange itself is initiated by the
app's own same-origin JavaScript, so the CSRF guard (which correctly returns 403
for a cross-site POST) does not distinguish "the app booted normally" from "an
attacker caused the app to boot with the attacker's `#tgWebAppData=` hash".

**What the attacker could gain:** if a valid attacker `initData` can be delivered
via a crafted URL/iframe, the victim's browser mints a session for the attacker's
account. The victim then uses what looks like a normal chat, and anything they
type/upload lands in the attacker's workspace. The hidden-iframe variant is made
stealthy by finding 1.

**Why this is unproven:** proving end-to-end needs a real Telegram launch (bot
token + webview) or a browser running the Telegram SDK with a real signed hash.
No real bot/initData is available in this tree, and I did not point anything at
production. The code path above is what makes it plausible; I am labelling it
suspected, not demonstrated.

**Smallest correct fix:** enforce `frame-ancestors` (finding 1) to remove the
hidden-iframe delivery, and consider binding the exchange to a one-time
first-party state value or requiring an explicit "switch account" confirmation
before replacing an existing session. At minimum, document this as an accepted
Telegram-Mini-App risk.

---

## What I checked and found solid

These are the places a review like this usually finds something; here they hold.

**Session cookie transport.** `lib/session.ts:39-47` sets
`HttpOnly; SameSite=None; Secure; Path=/; Max-Age=604800` — exactly the contract
for the Telegram cross-site iframe. The token is never returned in the
`/api/session` body (`app/api/session/route.ts:117-121`) and is never rendered
into the DOM.

**CSRF on mutating routes.** `rejectCrossSite`
(`lib/route-helpers.ts:180-195`) refuses cross-site/same-site `Sec-Fetch-Site`,
non-self `Origin`, `Origin: null`, and header-less cookie-bearing requests. A
cross-site `POST /api/session` is refused before Ordo is called:

```
$ curl -X POST .../api/session -H 'origin: https://evil.example' \
       -H 'sec-fetch-site: cross-site' -H 'content-type: application/json' ...
HTTP/1.1 403 Forbidden
{"code":"forbidden"}
```

The media-type gate (`lib/route-helpers.ts:230-238`) additionally refuses the
only shapes a cross-site HTML form can send. GET routes are read-only.

**Secret exposure.** I built with a sentinel key and grepped the shipped assets:

```
$ ORDO_API_KEY=SUPERSECRET_SENTINEL_DO_NOT_SHIP ... npm run build
$ grep -rl "SUPERSECRET_SENTINEL_DO_NOT_SHIP" .next/static | wc -l   # 0
$ grep -rl "SUPERSECRET_SENTINEL_DO_NOT_SHIP" .next | wc -l          # 0
$ grep -rl "ORDO_API_KEY" .next/static | wc -l                        # 0
$ grep -rl "ORDO_API_URL" .next/static | wc -l                        # 0
$ find .next/static -name '*.map' | wc -l                             # 0
```

`ORDO_API_KEY`/`ORDO_API_URL` are read at call time (`lib/ordo.ts:41-55`), never
`NEXT_PUBLIC_`. The one `NEXT_PUBLIC_` reference in a client chunk is
`NEXT_PUBLIC_BOT_URL` in the balance wall, which is the one variable AGENTS.md
allows to be public.

**XSS through Markdown.** A throwaway Vitest file (added under
`components/__tests__`, run, then removed) rendered a safe https image as a
barrier plus each hostile payload. Results:

- `![x](javascript:alert(1))`, `![x](data:image/svg+xml;…)` → no `<img>`, no
  script-bearing attribute; Streamdown/hast-util-sanitize drops the scheme.
- raw `<img src=x onerror=…>`, `<script>`, `<svg onload=…>`, `<iframe>` → no
  live element; the script source appears as escaped text or is dropped.
- a `<script>` inside a ```` ```html ```` fence → `&lt;script&gt;` text only.
- `[x](javascript:…)`, `vbscript:`, `data:text/html`, entity-encoded
  `&#106;avascript:` → rendered as a blocked `<span>`, not an anchor.
- normal https links → `<button data-streamdown="link">` with no `href`
  (Streamdown `linkSafety` is on); `window.__pwned` was never set.

`sanitizeChannel` (`lib/route-helpers.ts:701-726`) also allow-lists gate-channel
URL schemes, and the gate screen still re-checks with `httpsUrl`
(`components/gate-screen.tsx:129-146`), so a `javascript:` channel URL cannot
reach an `href`. `httpsUrl` (`lib/url.ts`) rejects credentials and non-http(s)
schemes. No application code uses `dangerouslySetInnerHTML`; the only occurrence
is Streamdown's Mermaid renderer (`node_modules/streamdown/dist/chunk-7TTQLYRW.js`),
and Mermaid is not enabled in `components/ai-elements/message.tsx:145-154`.

**Path / filename traversal.** `encodeCid` (`lib/cid.ts:45-58`) admits only a
first-alphanumeric subset of unreserved characters, so `/`, `?`, `#`, `%`, `\`
and leading `..` cannot rewrite the outbound Ordo URL. `isSafeUploadName`
(`lib/route-helpers.ts:625-660`) and the upload route
(`app/api/conversations/[cid]/uploads/route.ts:57-64`) reject traversal,
separators, control characters, percent-encoded traversal after one decode, and
extra/renamed file parts. One residual I could not judge without Ordo: a
double-encoded name (`%252e%252e%252f…`) passes this validator because one decode
yields `%2e%2e%2f…`; whether that is dangerous depends on how many times Ordo
decodes before using it. Label: unproven, not a Mini-App defect on its own.

**Request body caps.** `readBodyCapped` (`lib/route-helpers.ts:350-394`) reads
the stream itself and cancels at the cap, so a chunked body cannot bypass the
64 KB / 20 MB limits by omitting `Content-Length`; the tests
(`app/api/__tests__/body-caps-undeclared.test.ts`) cover that. The CSP sink has
its own bounded reader (`app/api/csp-report/route.ts:86-117`).

**Supply chain.** `package-lock.json` is v3, every non-bundled package resolves
to `https://registry.npmjs.org/` with an `integrity` hash; no git/file/`http://`
dependencies. `cn@0.5.0` is the shadcn class-name merger
(`repository: github.com/shadcn-ui/cn`), has no install script, and its dist is
plain class merging. The only `hasInstallScript` packages in the lock are
dev-only (`esbuild`, `fsevents` optional, `unrs-resolver`). `streamdown` and
`@streamdown/code` are pinned exact. Several runtime deps use caret ranges, but
`npm ci` is still reproducible from the lock; I would pin the security-sensitive
ones eventually, not as a finding.

**Telegram-specific.** `initDataUnsafe` is never read. The only user data put
into the DOM are chat text, tool names/filenames and channel titles, all rendered
as React text. The session token is httpOnly and the service key never enters the
client bundle.

---

## The five things I would fix first

1. **Enforce `frame-ancestors` now** (an enforcing header containing only that
   directive is enough), and make `security-headers.test.ts` assert the enforcing
   header rather than pinning report-only as sufficient. This removes the
   clickjacking primitive behind finding 5's stealth variant.
2. **Add rate limiting and concurrency caps** in front of `/api/*`: one in-flight
   turn and one upload per session, a global in-flight cap, and an edge/IP limit
   (especially for the unauthenticated `/api/session` and `/api/csp-report`).
3. **Add a deadline to `ordoFetch`** for every non-streaming proxy and map it to
   `504 { code: "error" }`; keep the existing SSE deadline.
4. **Reduce upload memory amplification**: stream the multipart file to Ordo
   instead of buffering the bytes and then constructing a second copy, or lower
   the accepted concurrent-upload budget substantially.
5. **Harden `/api/session` against login CSRF / account swapping** (one-time
   first-party state or an explicit switch confirmation, plus enforced framing),
   and document the Telegram `initData` hash risk if it is accepted.

---

## Suspected but not proven

- **Login CSRF via `#tgWebAppData=`** (finding 5): the code path exists, but
  delivering a valid attacker `initData` through a real Telegram webview was not
  testable here (needs a bot token / real signed initData). No production target
  was contacted.
- **Double-percent-encoded upload filenames** (`%252e%252e%252f…`): the Mini App
  forwards them because one decode is inert; danger depends on whether Ordo
  decodes again before using the name. The contract does not say.
- **Mermaid raw SVG**: Streamdown has a `dangerouslySetInnerHTML` sink for
  Mermaid output. It is unreachable with the current config, but enabling the
  Mermaid plugin would make model-controlled SVG text reach that sink; it would
  then need its own sanitizer review before being turned on.
- **CSP report volume**: per-request output is bounded and non-forgeable; with no
  per-client rate limit, total disk growth is still attacker-paced. Not measured
  under sustained load.
